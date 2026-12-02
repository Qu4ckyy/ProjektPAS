// Lista oczekujących: zapis, soldOut, odczyt, wypisanie (karta A) — CONTRACT.md §0b D23, D24, D28, D30, D33,
// §2 „waitlist”, §3 „Lista oczekujących — szczegóły”, Z56, Z58–Z63. Właściciel: Kamil.
import { randomBytes } from "node:crypto";
import { MongoServerError, type Collection } from "mongodb";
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

/**
 * Blokada zapisów kursu — osobne pole w waitlist_state, niezależne od blokady przebiegu kolejki (D26).
 * Zapisy na jeden kurs idą po kolei: seq przydzielony i wstawiony bez przerwy, więc pozycja z odpowiedzi
 * 201 jest dokładna także przy równoległych zapisach (Z58), a limit 200 nie przecieka (Z61).
 * Funkcja, która padła, zostawia blokadę najwyżej na JOIN_LOCK_MS.
 */
type JoinLockState = WaitlistState & { joinLockUntil?: Date; joinLockId?: string };

const JOIN_LOCK_MS = 5_000;
/** Ile najdłużej czekamy na swoją kolej — przy limicie 40 żądań / 10 s / IP z zapasem. */
const JOIN_LOCK_WAIT_MS = 8_000;
const JOIN_LOCK_STEP_MS = 25;

async function waitlistCollection(): Promise<Collection<WaitlistEntry>> {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

async function stateCollection(): Promise<Collection<JoinLockState>> {
  return (await getDb()).collection<JoinLockState>(WAITLIST_STATE_COLLECTION);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** waitlistId: 32 znaki hex (D33). Zły format (abc, ObjectId, {"$ne":null}, 300 znaków) → 404 bez zapytania (Z62). */
export function isWaitlistId(id: unknown): id is string {
  return typeof id === "string" && WAITLIST_ID_REGEX.test(id);
}

/** Ile osób czeka (waiting) na kurs. Woła też createReservation (D28). */
export async function countWaiting(eventId: string): Promise<number> {
  const waitlist = await waitlistCollection();
  return waitlist.countDocuments({ eventId, status: "waiting" });
}

/** D24: każde miejsce zajęte albo ktoś czeka w kolejce. Wolne miejsce, na które czeka kolejka, należy do kolejki. */
export async function isSoldOut(event: Pick<TrainEvent, "_id" | "seats">, takenSeats: string[]): Promise<boolean> {
  const taken = new Set(takenSeats);
  if (event.seats.every((seatId) => taken.has(seatId))) return true;
  return (await countWaiting(event._id)) > 0;
}

/** soldOut z samych takenSeats — gdy kolejka nie odpowiada (Z75). */
function allSeatsTaken(event: Pick<TrainEvent, "seats">, takenSeats: string[]): boolean {
  const taken = new Set(takenSeats);
  return event.seats.every((seatId) => taken.has(seatId));
}

/**
 * Zajętość kursu dla GET /api/events/:id i strony kursu: najpierw przesuwa kolejkę, potem takenSeats
 * i soldOut (D24). Awaria kolejki nie psuje odpowiedzi — soldOut liczony z samych takenSeats (Z75).
 */
export async function getEventAvailability(
  event: Pick<TrainEvent, "_id" | "seats">,
): Promise<{ takenSeats: string[]; soldOut: boolean }> {
  try {
    await processWaitlist(event._id);
  } catch (err) {
    // processWaitlist nie powinien rzucać (§6) — bezpiecznik na wypadek błędu w karcie B.
    console.error(`[waitlist] processWaitlist(${event._id}) rzucił:`, err);
  }
  const takenSeats = await getTakenSeats(event._id);
  try {
    return { takenSeats, soldOut: await isSoldOut(event, takenSeats) };
  } catch (err) {
    console.error(`[waitlist] soldOut dla ${event._id} bez kolejki:`, err);
    return { takenSeats, soldOut: allSeatsTaken(event, takenSeats) };
  }
}

/** §2: 1 + liczba waiting z mniejszym seq na tym kursie (indeks { eventId, status, seq }); inne statusy → null. */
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

/** Upsert dokumentu stanu kursu — przy dwóch naraz jeden dostaje E11000 na _id, wtedy jeszcze raz. */
async function upsertState<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof MongoServerError) || err.code !== 11000) throw err;
    return run();
  }
}

/**
 * Przejęcie blokady zapisów kursu. Czeka na swoją kolej najwyżej JOIN_LOCK_WAIT_MS; potem rusza bez blokady
 * (zapis i tak chroni unikalny indeks — w najgorszym razie pozycja w odpowiedzi 201 jest przybliżona).
 */
async function acquireJoinLock(eventId: string): Promise<string | null> {
  const state = await stateCollection();
  const lockId = randomBytes(8).toString("hex");
  const deadline = Date.now() + JOIN_LOCK_WAIT_MS;
  for (;;) {
    const now = new Date();
    try {
      const taken = await state.updateOne(
        { _id: eventId, $or: [{ joinLockUntil: { $exists: false } }, { joinLockUntil: { $lt: now } }] },
        { $set: { joinLockUntil: new Date(now.getTime() + JOIN_LOCK_MS), joinLockId: lockId }, $setOnInsert: { seq: 0 } },
        { upsert: true },
      );
      if (taken.modifiedCount === 1 || taken.upsertedCount === 1) return lockId;
    } catch (err) {
      // E11000 przy upsercie = dokument kursu już jest, a blokada zajęta — czekamy jak przy zajętej.
      if (!isDuplicateKeyError(err)) throw err;
    }
    if (Date.now() >= deadline) {
      console.error(`[waitlist] Blokada zapisów ${eventId} zajęta dłużej niż ${JOIN_LOCK_WAIT_MS} ms — zapis bez blokady.`);
      return null;
    }
    await sleep(JOIN_LOCK_STEP_MS + Math.floor(Math.random() * JOIN_LOCK_STEP_MS));
  }
}

/** Zwalnia tylko własną blokadę — cudzej (po wygaśnięciu naszej) nie ruszamy. */
async function releaseJoinLock(eventId: string, lockId: string | null): Promise<void> {
  if (!lockId) return;
  try {
    const state = await stateCollection();
    await state.updateOne({ _id: eventId, joinLockId: lockId }, { $unset: { joinLockUntil: "", joinLockId: "" } });
  } catch (err) {
    console.error(`[waitlist] Nie udało się zwolnić blokady zapisów ${eventId}:`, err);
  }
}

/** Kolejny seq kursu z atomowego licznika ($inc, upsert). Nigdy się nie powtarza (Z58). */
async function nextSeq(eventId: string): Promise<number> {
  const state = await stateCollection();
  const doc = await upsertState(() =>
    state.findOneAndUpdate({ _id: eventId }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" }),
  );
  if (!doc) throw new Error(`waitlist_state: brak licznika dla ${eventId}`);
  return doc.seq;
}

async function existingResult(entry: WaitlistEntry): Promise<JoinWaitlistResult> {
  // Aktywny zapis to waiting albo offered; offered nie ma pozycji, ale odpowiedź zapisu wymaga liczby (§3).
  return { ok: true, created: false, waitlistId: entry._id, position: (await positionOf(entry)) ?? 0 };
}

/**
 * POST /api/events/:id/waitlist — §3 „Zapis”, kroki 3–7. Input po validateWaitlistBody (e-mail po D13).
 * Limit ruchu i walidację robi route (kroki 1–2).
 */
export async function joinWaitlist(eventId: string, input: JoinWaitlistBody): Promise<JoinWaitlistResult> {
  // 3. Kurs.
  const event = await getEvent(eventId);
  if (!event) return { ok: false, error: "EVENT_NOT_FOUND" };
  if (hasDeparted(event)) return { ok: false, error: "EVENT_DEPARTED" };

  // 4. Najpierw przesunięcie kolejki, dopiero potem soldOut (D24, Z59).
  const { soldOut } = await getEventAvailability(event);
  if (!soldOut) return { ok: false, error: "EVENT_NOT_SOLD_OUT" };

  const waitlist = await waitlistCollection();
  const lockId = await acquireJoinLock(event._id);
  try {
    // 5. Ta sama osoba (e-mail po D13) z aktywnym zapisem → ten sam waitlistId (Z60).
    const existing = await waitlist.findOne({ eventId: event._id, email: input.email, active: true });
    if (existing) return existingResult(existing);

    // 6. Limit aktywnych zapisów na kurs (Z61).
    if ((await waitlist.countDocuments({ eventId: event._id, active: true })) >= WAITLIST_MAX_ACTIVE) {
      return { ok: false, error: "WAITLIST_FULL" };
    }

    // 7. seq z atomowego licznika, wstawienie waiting.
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
      // Równoległy zapis tego samego e-maila wygrał (np. bez blokady) → jego waitlistId (Z60).
      const winner = await waitlist.findOne({ eventId: event._id, email: input.email, active: true });
      if (!winner) throw err;
      return existingResult(winner);
    }
    return { ok: true, created: true, waitlistId: entry._id, position: (await positionOf(entry)) ?? 1 };
  } finally {
    await releaseJoinLock(event._id, lockId);
  }
}

/** GET /api/waitlist/:id — przesuwa kolejkę kursu i oddaje świeży stan. null = brak zapisu. */
export async function getWaitlistStatus(id: string): Promise<WaitlistResponse | null> {
  if (!isWaitlistId(id)) return null;
  const waitlist = await waitlistCollection();
  const entry = await waitlist.findOne({ _id: id }, { projection: { eventId: 1 } });
  if (!entry) return null;
  await processWaitlist(entry.eventId);
  const fresh = await waitlist.findOne({ _id: id });
  return fresh ? toResponse(fresh) : null;
}

/** Ile razy ponawiamy wypisanie, gdy status zmienia się pod nami (waiting → offered → missed…). */
const LEAVE_ATTEMPTS = 3;

/**
 * DELETE /api/waitlist/:id (D30): waiting → left atomowo; offered → cancelOffer (B) → left albo done
 * (→ ALREADY_PAID); done → ALREADY_PAID; left / missed → bez zmian. Wyścig z ofertą (zapis właśnie
 * przeszedł waiting → offered) nie gubi wypisania: ponowny odczyt i obsługa nowego statusu (Z63).
 */
export async function leaveWaitlist(id: string): Promise<LeaveWaitlistResult> {
  if (!isWaitlistId(id)) return { ok: false, error: "WAITLIST_NOT_FOUND" };
  const waitlist = await waitlistCollection();
  let entry = await waitlist.findOne({ _id: id });
  if (!entry) return { ok: false, error: "WAITLIST_NOT_FOUND" };
  const { eventId } = entry;

  for (let attempt = 0; attempt < LEAVE_ATTEMPTS && entry; attempt++) {
    if (entry.status === "done") return { ok: false, error: "ALREADY_PAID" };
    if (entry.status === "left" || entry.status === "missed") break;

    if (entry.status === "waiting") {
      const left = await waitlist.updateOne(
        { _id: id, status: "waiting" },
        { $set: { status: "left", active: false, updatedAt: new Date() } },
      );
      if (left.modifiedCount === 1) break;
    } else {
      // offered: zamknięcie rezerwacji oferty atomowo (karta B); opłacona zdążyła → bilet zostaje.
      const result = await cancelOffer(id);
      if (result === "done") return { ok: false, error: "ALREADY_PAID" };
      if (result === "left") break;
    }
    // Status zmienił się między odczytem a zmianą — czytamy jeszcze raz i obsługujemy nowy.
    entry = await waitlist.findOne({ _id: id });
  }

  // Zwolnione miejsce od razu dla następnej osoby.
  await processWaitlist(eventId);
  const fresh = await waitlist.findOne({ _id: id });
  if (!fresh) return { ok: false, error: "WAITLIST_NOT_FOUND" };
  if (fresh.status === "done") return { ok: false, error: "ALREADY_PAID" };
  return { ok: true, response: await toResponse(fresh) };
}
