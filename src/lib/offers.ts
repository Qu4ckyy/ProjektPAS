// Miejsce dla pierwszej osoby z kolejki (karta B) — CONTRACT.md §0b D25–D29, §3 „Przebieg kolejki”, „Zamknięcie oferty”.
// Właściciel: Eryk.
//
// STUB — implementuje Eryk (karta B): blokada kursu w waitlist_state.lockUntil (D26), obsługa wyścigów
// i przerwanych przebiegów (Z57, Z70). Zaślepka robi kroki 1–5 z §3 poprawnie dla JEDNEGO wywołania naraz.
import { MongoServerError, ObjectId, type Collection } from "mongodb";
import { runAfterResponse } from "@/lib/after";
import { getReservationTtlSeconds } from "@/lib/config";
import { getDb, isDuplicateKeyError, RESERVATIONS_COLLECTION, WAITLIST_COLLECTION } from "@/lib/db";
import { getEvent, hasDeparted } from "@/lib/events";
import { sendOfferEmail } from "@/lib/mail";
import { releaseExpired } from "@/lib/reservations";
import { isReservationId } from "@/lib/validation";
import type { Reservation, WaitlistEntry, WaitlistMissedReason } from "@/lib/types";

export type ProcessWaitlistResult = { offered: number; missed: number; done: number; skipped: boolean };

/** D27: miejsce po wygasłej rezerwacji trafia do kolejki dopiero 10 s po expiresAt (okno płatności D8). */
export const OFFER_GRACE_MS = 10_000;

async function collections(): Promise<{ waitlist: Collection<WaitlistEntry>; reservations: Collection<Reservation> }> {
  const db = await getDb();
  return {
    waitlist: db.collection<WaitlistEntry>(WAITLIST_COLLECTION),
    reservations: db.collection<Reservation>(RESERVATIONS_COLLECTION),
  };
}

/** offered → done / missed / left jednym atomowym update z warunkiem na status (§2). */
async function finishOffer(
  waitlist: Collection<WaitlistEntry>,
  waitlistId: string,
  status: "done" | "missed" | "left",
  missedReason?: WaitlistMissedReason,
): Promise<boolean> {
  const set: Partial<WaitlistEntry> = { status, active: false, updatedAt: new Date() };
  if (missedReason) set.missedReason = missedReason;
  const result = await waitlist.updateOne({ _id: waitlistId, status: "offered" }, { $set: set });
  return result.modifiedCount === 1;
}

function isWaitlistIdDuplicate(err: unknown): boolean {
  return err instanceof MongoServerError && Boolean(err.keyPattern && "waitlistId" in err.keyPattern);
}

/**
 * Przebieg kolejki kursu (§3, kroki 1–5). Nigdy nie rzuca — błąd tylko w logu i skipped: true (Z75).
 * STUB: bez blokady kursu i bez obsługi wyścigów.
 */
export async function processWaitlist(eventId: string): Promise<ProcessWaitlistResult> {
  const result: ProcessWaitlistResult = { offered: 0, missed: 0, done: 0, skipped: false };
  try {
    if (typeof eventId !== "string") return result;
    const { waitlist, reservations } = await collections();
    // Kurs bez aktywnych zapisów kończy się na jednym zapytaniu (§3).
    if ((await waitlist.countDocuments({ eventId, active: true }, { limit: 1 })) === 0) return result;
    const event = await getEvent(eventId);
    if (!event) return result;
    const now = new Date();

    // 1. Kurs odjechał → wszyscy czekający przepadają (Z72).
    if (hasDeparted(event, now)) {
      const departed = await waitlist.updateMany(
        { eventId, status: "waiting" },
        { $set: { status: "missed", active: false, missedReason: "departed", updatedAt: now } },
      );
      result.missed += departed.modifiedCount;
      return result;
    }

    // 2. Trwające oferty: opłacone → done, nieopłacone i nieważne (D27) → missed.
    const offers = await waitlist.find({ eventId, status: "offered" }).toArray();
    for (const offer of offers) {
      const reservation = isReservationId(offer.reservationId)
        ? await reservations.findOne({ _id: new ObjectId(offer.reservationId) })
        : null;
      if (reservation?.status === "paid") {
        if (await finishOffer(waitlist, offer._id, "done")) result.done++;
        continue;
      }
      const lapsed =
        !reservation ||
        reservation.status === "expired" ||
        !reservation.active ||
        reservation.expiresAt.getTime() < now.getTime() - OFFER_GRACE_MS;
      if (lapsed && (await finishOffer(waitlist, offer._id, "missed", "expired"))) result.missed++;
    }

    // 3. Wolne miejsca: bez aktywnej rezerwacji, która jest paid albo ma expiresAt > teraz − 10 s.
    const blocked = new Set(
      await reservations.distinct("seatId", {
        eventId,
        active: true,
        $or: [{ status: "paid" }, { expiresAt: { $gt: new Date(now.getTime() - OFFER_GRACE_MS) } }],
      }),
    );
    const freeSeats = event.seats.filter((seatId) => !blocked.has(seatId));

    // 4. Każde wolne miejsce dostaje pierwsza osoba z kolejki (najmniejszy seq, Z58).
    const newOffers: string[] = [];
    seats: for (const seatId of freeSeats) {
      for (;;) {
        const next = await waitlist.findOne({ eventId, status: "waiting" }, { sort: { seq: 1 } });
        if (!next) break seats;

        await releaseExpired(eventId, seatId);
        const createdAt = new Date();
        const expiresAt = new Date(
          Math.min(createdAt.getTime() + getReservationTtlSeconds() * 1000, new Date(event.startsAt).getTime()),
        );
        let reservation: Reservation = {
          _id: new ObjectId(),
          eventId,
          seatId,
          customerName: next.customerName,
          email: next.email,
          amount: event.price,
          code: null,
          status: "held",
          active: true,
          createdAt,
          expiresAt,
          waitlistId: next._id,
        };
        try {
          await reservations.insertOne(reservation);
        } catch (err) {
          if (!isDuplicateKeyError(err)) throw err;
          if (!isWaitlistIdDuplicate(err)) continue seats; // Miejsce zajęte — następne miejsce.
          // Rezerwacja dla tego zapisu już jest (przerwany przebieg) — tylko przejście do offered.
          const existing = await reservations.findOne({ waitlistId: next._id });
          if (!existing) continue;
          reservation = existing;
        }

        const offered = await waitlist.updateOne(
          { _id: next._id, status: "waiting" },
          {
            $set: {
              status: "offered",
              reservationId: reservation._id.toHexString(),
              seatId: reservation.seatId,
              offerExpiresAt: reservation.expiresAt,
              updatedAt: new Date(),
            },
          },
        );
        if (offered.modifiedCount === 0) {
          // Zapis zdążył zmienić status (np. left) — oddajemy miejsce i bierzemy następną osobę.
          await reservations.updateOne({ _id: reservation._id, status: "held" }, { $set: { status: "expired", active: false } });
          continue;
        }
        newOffers.push(next._id);
        if (reservation.seatId === seatId) continue seats;
      }
    }

    // 5. Mail z ofertą po odpowiedzi (karta C, D29).
    for (const waitlistId of newOffers) {
      await runAfterResponse("waitlist:offer", () => sendOfferEmail(waitlistId));
    }
    result.offered = newOffers.length;
    return result;
  } catch (err) {
    console.error(`[offers] processWaitlist(${eventId}) nie powiódł się:`, err);
    return { ...result, skipped: true };
  }
}

/** Zegar co minutę: każdy kurs z aktywnymi zapisami przez processWaitlist. */
export async function processAllWaitlists(): Promise<{ events: number; offered: number; missed: number }> {
  const { waitlist } = await collections();
  const eventIds = (await waitlist.distinct("eventId", { active: true })) as string[];
  const total = { events: eventIds.length, offered: 0, missed: 0 };
  for (const eventId of eventIds) {
    const result = await processWaitlist(eventId);
    total.offered += result.offered;
    total.missed += result.missed;
  }
  return total;
}

/**
 * Zamknięcie oferty (§3): najpierw rezerwacja held → expired, potem zapis offered → status.
 * Rezerwacja już opłacona → zapis done. Zwraca, w jakim stanie skończył zapis.
 */
async function closeOffer(
  waitlistId: string,
  status: "left" | "missed",
  missedReason?: WaitlistMissedReason,
): Promise<"closed" | "done" | "not_offered"> {
  const { waitlist, reservations } = await collections();
  const entry = await waitlist.findOne({ _id: waitlistId, status: "offered" });
  if (!entry) return "not_offered";

  const reservationId = isReservationId(entry.reservationId) ? new ObjectId(entry.reservationId) : null;
  if (reservationId) {
    await reservations.updateOne({ _id: reservationId, status: "held" }, { $set: { status: "expired", active: false } });
    const reservation = await reservations.findOne({ _id: reservationId }, { projection: { status: 1 } });
    if (reservation?.status === "paid") {
      await finishOffer(waitlist, waitlistId, "done");
      return "done";
    }
  }
  const closed = await finishOffer(waitlist, waitlistId, status, missedReason);
  await processWaitlist(entry.eventId);
  return closed ? "closed" : "not_offered";
}

/** DELETE w trakcie oferty (D30, karta A). Nie rzuca — błąd → "not_offered" i log. */
export async function cancelOffer(waitlistId: string): Promise<"left" | "done" | "not_offered"> {
  try {
    const result = await closeOffer(waitlistId, "left");
    return result === "closed" ? "left" : result;
  } catch (err) {
    console.error(`[offers] cancelOffer(${waitlistId}) nie powiódł się:`, err);
    return "not_offered";
  }
}

/** Mail z ofertą nie doszedł (D29, karta C): oferta → missed (undeliverable), miejsce dla następnej osoby. Nigdy nie rzuca. */
export async function markOfferUndeliverable(waitlistId: string, reason: "bounced" | "failed"): Promise<void> {
  try {
    const result = await closeOffer(waitlistId, "missed", "undeliverable");
    if (result === "closed") console.log(`[offers] Oferta ${waitlistId} niedoręczona (${reason}) → missed.`);
  } catch (err) {
    console.error(`[offers] markOfferUndeliverable(${waitlistId}, ${reason}) nie powiódł się:`, err);
  }
}
