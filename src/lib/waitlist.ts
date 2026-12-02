// Lista oczekujących: zapis, soldOut, odczyt, wypisanie (karta A) — CONTRACT.md §0b D23, D24, D28, D30, D33,
// §2 „waitlist”, §3 „Lista oczekujących — szczegóły”. Właściciel: Kamil.
//
// STUB — implementuje Kamil (karta A, prompt K4): wyścigi zapisów (E11000 → zwycięzca), wyścig DELETE z ofertą,
// awaria kolejki w soldOut. Zaślepka robi sprawdzenia z §3 po kolei, dla jednego wywołania naraz.
import { randomBytes } from "node:crypto";
import type { Collection } from "mongodb";
import { getDb, isDuplicateKeyError, WAITLIST_COLLECTION, WAITLIST_STATE_COLLECTION } from "@/lib/db";
import { getEvent, hasDeparted } from "@/lib/events";
import { cancelOffer, processWaitlist } from "@/lib/offers";
import { getTakenSeats } from "@/lib/reservations";
import {
  WAITLIST_ID_REGEX,
  type ErrorCode,
  type JoinWaitlistBody,
  type TrainEvent,
  type WaitlistEntry,
  type WaitlistResponse,
  type WaitlistState,
} from "@/lib/types";

/** Najwyżej tyle aktywnych zapisów (waiting + offered) na kurs (D23, Z61). */
export const WAITLIST_MAX_ACTIVE = 200;

/** Status HTTP i komunikat dla każdego błędu listy (CONTRACT.md §3, §4). */
export const WAITLIST_ERRORS = {
  EVENT_NOT_FOUND: { status: 404, message: "Nie ma takiego kursu." },
  EVENT_DEPARTED: { status: 409, message: "Ten pociąg już odjechał — nie można zapisać się na listę oczekujących." },
  EVENT_NOT_SOLD_OUT: { status: 409, message: "Na ten kurs są jeszcze wolne miejsca — zarezerwuj od razu." },
  WAITLIST_FULL: { status: 409, message: "Lista oczekujących na ten kurs jest pełna." },
  WAITLIST_NOT_FOUND: { status: 404, message: "Nie znaleziono zapisu na listę oczekujących." },
  ALREADY_PAID: { status: 409, message: "Bilet z tej oferty jest już opłacony — nie można się wypisać." },
} as const satisfies Partial<Record<ErrorCode, { status: number; message: string }>>;

export type JoinWaitlistResult =
  | { ok: true; created: boolean; waitlistId: string; position: number }
  | { ok: false; error: "EVENT_NOT_FOUND" | "EVENT_DEPARTED" | "EVENT_NOT_SOLD_OUT" | "WAITLIST_FULL" };

export type LeaveWaitlistResult =
  | { ok: true; response: WaitlistResponse }
  | { ok: false; error: "WAITLIST_NOT_FOUND" | "ALREADY_PAID" };

async function waitlistCollection(): Promise<Collection<WaitlistEntry>> {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

/** waitlistId: 32 znaki hex (D33). Zły format → 404 bez zapytania do bazy (Z62). */
export function isWaitlistId(id: unknown): id is string {
  return typeof id === "string" && WAITLIST_ID_REGEX.test(id);
}

/** Ile osób czeka (waiting) na kurs. Woła też createReservation (D28). */
export async function countWaiting(eventId: string): Promise<number> {
  const waitlist = await waitlistCollection();
  return waitlist.countDocuments({ eventId, status: "waiting" });
}

/** D24: każde miejsce zajęte albo ktoś czeka w kolejce. */
export async function isSoldOut(event: Pick<TrainEvent, "_id" | "seats">, takenSeats: string[]): Promise<boolean> {
  const taken = new Set(takenSeats);
  if (event.seats.every((seatId) => taken.has(seatId))) return true;
  return (await countWaiting(event._id)) > 0;
}

/**
 * Zajętość kursu dla GET /api/events/:id i strony kursu: najpierw przesuwa kolejkę, potem takenSeats
 * i soldOut (D24). Awaria kolejki nie psuje odpowiedzi — soldOut liczony z samych takenSeats (Z75).
 */
export async function getEventAvailability(
  event: Pick<TrainEvent, "_id" | "seats">,
): Promise<{ takenSeats: string[]; soldOut: boolean }> {
  await processWaitlist(event._id);
  const takenSeats = await getTakenSeats(event._id);
  try {
    return { takenSeats, soldOut: await isSoldOut(event, takenSeats) };
  } catch (err) {
    console.error(`[waitlist] soldOut dla ${event._id} bez kolejki:`, err);
    const taken = new Set(takenSeats);
    return { takenSeats, soldOut: event.seats.every((seatId) => taken.has(seatId)) };
  }
}

/** §2: 1 + liczba waiting z mniejszym seq na tym kursie; inne statusy → null. */
async function positionOf(entry: Pick<WaitlistEntry, "eventId" | "status" | "seq">): Promise<number | null> {
  if (entry.status !== "waiting") return null;
  const waitlist = await waitlistCollection();
  return 1 + (await waitlist.countDocuments({ eventId: entry.eventId, status: "waiting", seq: { $lt: entry.seq } }));
}

/** Jawna lista pól — nigdy e-mail ani imię (Z62). */
async function toResponse(entry: WaitlistEntry): Promise<WaitlistResponse> {
  const withReservation = entry.status === "offered" || entry.status === "done";
  return {
    waitlistId: entry._id,
    eventId: entry.eventId,
    status: entry.status,
    position: await positionOf(entry),
    ...(withReservation && entry.reservationId ? { reservationId: entry.reservationId } : {}),
    ...(entry.status === "offered" && entry.offerExpiresAt ? { offerExpiresAt: entry.offerExpiresAt.toISOString() } : {}),
  };
}

/** Kolejny seq kursu z atomowego licznika (upsert). */
async function nextSeq(eventId: string): Promise<number> {
  const state = (await getDb()).collection<WaitlistState>(WAITLIST_STATE_COLLECTION);
  const doc = await state.findOneAndUpdate(
    { _id: eventId },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  if (!doc) throw new Error(`waitlist_state: brak licznika dla ${eventId}`);
  return doc.seq;
}

/** POST /api/events/:id/waitlist — §3 „Zapis”, kroki 3–7. Input po validateWaitlistBody. */
export async function joinWaitlist(eventId: string, input: JoinWaitlistBody): Promise<JoinWaitlistResult> {
  const event = await getEvent(eventId);
  if (!event) return { ok: false, error: "EVENT_NOT_FOUND" };
  if (hasDeparted(event)) return { ok: false, error: "EVENT_DEPARTED" };

  await processWaitlist(event._id);
  if (!(await isSoldOut(event, await getTakenSeats(event._id)))) return { ok: false, error: "EVENT_NOT_SOLD_OUT" };

  const waitlist = await waitlistCollection();
  const existing = await waitlist.findOne({ eventId: event._id, email: input.email, active: true });
  if (existing) return { ok: true, created: false, waitlistId: existing._id, position: (await positionOf(existing)) ?? 0 };

  if ((await waitlist.countDocuments({ eventId: event._id, active: true })) >= WAITLIST_MAX_ACTIVE) {
    return { ok: false, error: "WAITLIST_FULL" };
  }

  const now = new Date();
  const entry: WaitlistEntry = {
    _id: randomBytes(16).toString("hex"),
    eventId: event._id,
    customerName: input.customerName,
    email: input.email,
    seq: await nextSeq(event._id),
    status: "waiting",
    active: true,
    joinedAt: now,
    updatedAt: now,
  };
  try {
    await waitlist.insertOne(entry);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    // Równoległy zapis tego samego e-maila wygrał (Z60).
    const winner = await waitlist.findOne({ eventId: event._id, email: input.email, active: true });
    if (!winner) throw err;
    return { ok: true, created: false, waitlistId: winner._id, position: (await positionOf(winner)) ?? 0 };
  }
  return { ok: true, created: true, waitlistId: entry._id, position: (await positionOf(entry)) ?? 0 };
}

/** GET /api/waitlist/:id — przesuwa kolejkę kursu i oddaje świeży stan. null = brak zapisu. */
export async function getWaitlistStatus(id: string): Promise<WaitlistResponse | null> {
  if (!isWaitlistId(id)) return null;
  const waitlist = await waitlistCollection();
  const entry = await waitlist.findOne({ _id: id });
  if (!entry) return null;
  await processWaitlist(entry.eventId);
  const fresh = await waitlist.findOne({ _id: id });
  return fresh ? toResponse(fresh) : null;
}

/** DELETE /api/waitlist/:id (D30): waiting → left, offered → cancelOffer, done → ALREADY_PAID, left/missed bez zmian. */
export async function leaveWaitlist(id: string): Promise<LeaveWaitlistResult> {
  if (!isWaitlistId(id)) return { ok: false, error: "WAITLIST_NOT_FOUND" };
  const waitlist = await waitlistCollection();
  const entry = await waitlist.findOne({ _id: id });
  if (!entry) return { ok: false, error: "WAITLIST_NOT_FOUND" };

  if (entry.status === "done") return { ok: false, error: "ALREADY_PAID" };
  if (entry.status === "waiting") {
    await waitlist.updateOne(
      { _id: id, status: "waiting" },
      { $set: { status: "left", active: false, updatedAt: new Date() } },
    );
  } else if (entry.status === "offered") {
    if ((await cancelOffer(id)) === "done") return { ok: false, error: "ALREADY_PAID" };
  }

  await processWaitlist(entry.eventId);
  const fresh = await waitlist.findOne({ _id: id });
  if (!fresh) return { ok: false, error: "WAITLIST_NOT_FOUND" };
  return { ok: true, response: await toResponse(fresh) };
}
