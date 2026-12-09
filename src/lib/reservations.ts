// Rezerwacja i wygasanie miejsc — CONTRACT.md §2, §3, §7. Właściciel: Eryk. Płatność: src/lib/payments.ts.
// Funkcje zwracają { ok: false, error } dla błędów biznesowych; wyjątek = błąd infrastruktury (→ 500).
import { ObjectId, type Collection } from "mongodb";
import { getReservationTtlSeconds } from "@/lib/config";
import { getDb, isDuplicateKeyError, RESERVATIONS_COLLECTION } from "@/lib/db";
import { runAfterResponse } from "@/lib/after";
import { getEvent, hasDeparted } from "@/lib/events";
import { earnForPurchase, settleLoyalty } from "@/lib/loyalty";
import { sendTicketEmail } from "@/lib/mail";
import { processWaitlist } from "@/lib/offers";
import { syncCheckoutSession } from "@/lib/payments";
import { isReservationId, normalizeTicketCode } from "@/lib/validation";
import { countWaiting } from "@/lib/waitlist";
import type {
  CreateReservationBody,
  ErrorCode,
  Reservation,
  ReservationResponse,
  ReservationSource,
  TicketResponse,
  TrainEvent,
} from "@/lib/types";

/** Status HTTP i komunikat dla każdego błędu biznesowego (CONTRACT.md §3, §4). */
export const RESERVATION_ERRORS = {
  EVENT_NOT_FOUND: { status: 404, message: "Nie ma takiego kursu." },
  INVALID_SEAT: { status: 400, message: "W tym pociągu nie ma takiego miejsca." },
  EVENT_DEPARTED: { status: 409, message: "Ten pociąg już odjechał — nie można zarezerwować miejsca." },
  SEAT_TAKEN: { status: 409, message: "To miejsce jest już zajęte." },
  RESERVATION_NOT_FOUND: { status: 404, message: "Nie znaleziono rezerwacji." },
  RESERVATION_EXPIRED: { status: 410, message: "Rezerwacja wygasła, miejsce wróciło do puli." },
  TICKET_NOT_FOUND: { status: 404, message: "Nie znaleziono biletu." },
  ALREADY_PAID: { status: 409, message: "Ta rezerwacja jest już opłacona." },
  PAYMENT_REQUIRED: { status: 402, message: "Bilet trzeba najpierw opłacić." },
} as const satisfies Partial<Record<ErrorCode, { status: number; message: string }>>;

export type CreateReservationResult =
  /** replay: identyczne żądanie trafiło w istniejącą rezerwację tej samej osoby (D6) → 200 zamiast 201. */
  | { ok: true; replay: boolean; reservationId: string; expiresAt: Date; amount: number }
  /** [E4] message: komunikat inny niż w RESERVATION_ERRORS (SEAT_TAKEN, gdy na kurs czeka kolejka — D28). */
  | { ok: false; error: "EVENT_NOT_FOUND" | "INVALID_SEAT" | "EVENT_DEPARTED" | "SEAT_TAKEN"; message?: string };

/** [E4] D28: wolne miejsce, na które czeka kolejka, należy do kolejki. */
export const WAITLIST_SEAT_TAKEN_MESSAGE = "Na ten kurs czeka kolejka — zapisz się na listę oczekujących.";

/** Insert → blokada → ponowny insert: blokująca rezerwacja może wygasnąć tuż przed nami. */
const MAX_INSERT_ATTEMPTS = 3;

/** [E3] Pobranie punktów w pending dłużej niż tyle = przerwane (padła funkcja), można je przejąć (§2). */
const STALE_SPEND_MS = 2 * 60_000;

async function reservationsCollection(): Promise<Collection<Reservation>> {
  return (await getDb()).collection<Reservation>(RESERVATIONS_COLLECTION);
}

/**
 * Wygasłe rezerwacje (held, expiresAt <= teraz) → status "expired", active false — zwalnia
 * unikalny indeks, więc miejsce da się zarezerwować ponownie (Z2). Kupionych nie rusza (Z5).
 * Zwraca liczbę zwolnionych rezerwacji.
 */
export async function releaseExpired(eventId: string, seatId?: string): Promise<number> {
  const reservations = await reservationsCollection();
  const result = await reservations.updateMany(
    {
      eventId,
      ...(seatId === undefined ? {} : { seatId }),
      status: "held",
      active: true,
      expiresAt: { $lte: new Date() },
    },
    { $set: { status: "expired", active: false } },
  );
  return result.modifiedCount;
}

/**
 * Zajęte miejsca kursu: active ORAZ (kupione LUB rezerwacja jeszcze ważna) — CONTRACT.md §2.
 * Woła ją Kamil w GET /api/events/:id — sygnatura stała.
 */
export async function getTakenSeats(eventId: string): Promise<string[]> {
  if (typeof eventId !== "string") return [];
  const reservations = await reservationsCollection();
  const seats = await reservations.distinct("seatId", {
    eventId,
    active: true,
    $or: [{ status: "paid" }, { expiresAt: { $gt: new Date() } }],
  });
  return seats.sort();
}

/**
 * Aktywna rezerwacja tego miejsca należy do tej samej osoby (D6) — powtórka zamiast nowej rezerwacji.
 * [E5] D37: tylko w obrębie jednego źródła — strona albo ten sam partner i kanał. Te same dane od innego
 * partnera (albo ze strony) to cudza rezerwacja → SEAT_TAKEN; inaczej partner B dostałby id rezerwacji A.
 */
function isSamePerson(
  holder: Pick<Reservation, "customerName" | "email" | "partner">,
  customerName: string,
  email: string,
  source?: ReservationSource,
): boolean {
  return (
    holder.customerName === customerName &&
    holder.email.toLowerCase() === email.toLowerCase() &&
    holder.partner?.id === source?.partnerId &&
    holder.partner?.channel === source?.channel
  );
}

/** D6: miejsce trzyma ważna (albo opłacona) rezerwacja tej samej osoby → ta sama rezerwacja. */
async function replayOf(
  reservations: Collection<Reservation>,
  eventId: string,
  seatId: string,
  customerName: string,
  email: string,
  source?: ReservationSource,
): Promise<CreateReservationResult | null> {
  const holder = await reservations.findOne({ eventId, seatId, active: true });
  if (!holder || !isSamePerson(holder, customerName, email, source)) return null;
  if (holder.status !== "paid" && holder.expiresAt <= new Date()) return null;
  return { ok: true, replay: true, reservationId: holder._id.toHexString(), expiresAt: holder.expiresAt, amount: holder.amount };
}

/**
 * Rezerwacja miejsca. Input po validateReservationBody (stringi, trim, e-mail małymi literami).
 * Przed podwójną rezerwacją chroni unikalny indeks: przy równoległych żądaniach dokładnie jeden
 * insert przechodzi, reszta dostaje E11000 (Z1) i sprawdza, czyja jest blokująca rezerwacja:
 * tej samej osoby → ta sama rezerwacja (D6, Z22), kogoś innego → SEAT_TAKEN.
 * [E5] source — rezerwacja założona kluczem partnera (API albo MCP, D37, D40): zapisuje pole partner,
 * a powtórka D6 działa tylko w obrębie tego samego źródła. partnerId zawsze z klucza, nigdy z body.
 */
export async function createReservation(
  input: CreateReservationBody,
  source?: ReservationSource,
): Promise<CreateReservationResult> {
  const { eventId, seatId, customerName, email } = input;

  const event = await getEvent(eventId);
  if (!event) return { ok: false, error: "EVENT_NOT_FOUND" };
  if (!event.seats.includes(seatId)) return { ok: false, error: "INVALID_SEAT" };
  if (hasDeparted(event)) return { ok: false, error: "EVENT_DEPARTED" };

  const reservations = await reservationsCollection();

  // [E4] D28, Z56: gdy na kurs ktoś czeka, najpierw przesuwamy kolejkę; jeśli nadal ktoś czeka, wolne
  // miejsce należy do kolejki. Kolejka przed releaseExpired — inaczej obcy POST zamknąłby wygasłą
  // rezerwację jeszcze w oknie płatności D8 i ominąłby okno D27. Powtórka rezerwacji, którą ta osoba już
  // ma (D6, np. właściciel oferty), działa jak dotąd — sprawdzana przed kolejką i po jej przesunięciu
  // (przebieg mógł właśnie dać tej osobie ofertę na to miejsce). Kurs bez kolejki: jedno countWaiting.
  if ((await countWaiting(event._id)) > 0) {
    const replay = await replayOf(reservations, event._id, seatId, customerName, email, source);
    if (replay) return replay;
    await processWaitlist(event._id);
    if ((await countWaiting(event._id)) > 0) {
      return (
        (await replayOf(reservations, event._id, seatId, customerName, email, source)) ?? {
          ok: false,
          error: "SEAT_TAKEN",
          message: WAITLIST_SEAT_TAKEN_MESSAGE,
        }
      );
    }
  }

  await releaseExpired(event._id, seatId);

  for (let attempt = 0; attempt < MAX_INSERT_ATTEMPTS; attempt++) {
    const createdAt = new Date();
    // Nie dłużej niż do odjazdu (CONTRACT.md §2, Z21) — po odjeździe płatność daje zwrot.
    const expiresAt = new Date(
      Math.min(createdAt.getTime() + getReservationTtlSeconds() * 1000, new Date(event.startsAt).getTime()),
    );
    const doc: Reservation = {
      _id: new ObjectId(),
      eventId: event._id,
      seatId,
      customerName,
      email,
      amount: event.price,
      code: null,
      status: "held",
      active: true,
      createdAt,
      expiresAt,
      ...(source ? { partner: { id: source.partnerId, channel: source.channel } } : {}),
    };
    try {
      await reservations.insertOne(doc);
      return { ok: true, replay: false, reservationId: doc._id.toHexString(), expiresAt, amount: doc.amount };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    const holder = await reservations.findOne({ eventId: event._id, seatId, active: true });
    if (!holder) continue; // Zwolniona między insertem a odczytem.
    if (holder.status !== "paid" && holder.expiresAt <= new Date()) {
      await releaseExpired(event._id, seatId);
      continue;
    }
    if (isSamePerson(holder, customerName, email, source)) {
      return {
        ok: true,
        replay: true,
        reservationId: holder._id.toHexString(),
        expiresAt: holder.expiresAt,
        amount: holder.amount,
      };
    }
    return { ok: false, error: "SEAT_TAKEN" };
  }
  return { ok: false, error: "SEAT_TAKEN" };
}

/**
 * GET /api/reservations/:id — bez e-maila (Z11), status wyliczony względem teraz. Gdy rezerwacja
 * czeka na płatność, pyta Stripe o sesję — strona powrotu nie czeka na spóźniony webhook (Z31).
 */
export async function getReservation(id: string): Promise<ReservationResponse | null> {
  if (!isReservationId(id)) return null;
  const reservations = await reservationsCollection();
  const _id = new ObjectId(id);
  let doc = await reservations.findOne({ _id }, { projection: { email: 0 } });
  if (!doc) return null;
  const event = await getEvent(doc.eventId);
  if (!event) return null;

  if (doc.status === "held" && doc.payment?.sessionId && doc.expiresAt > new Date()) {
    if (await syncCheckoutSession(id, doc.payment.sessionId)) {
      doc = (await reservations.findOne({ _id }, { projection: { email: 0 } })) ?? doc;
    }
  }
  // [E3] Punkty pobrane za rezerwację, która przepadła, wracają na kartę (D17). Zamknięcie od razu,
  // Voucherify po odpowiedzi — klient widzi „wygasła”, a punkty wracają chwilę później.
  if (doc.loyalty?.spend?.status === "done" && doc.status !== "paid") {
    await settleLoyalty({ reservationId: id });
    doc = (await reservations.findOne({ _id }, { projection: { email: 0 } })) ?? doc;
  }
  // [E3] Zaległe naliczenie punktów i mail (Z54) — po odpowiedzi; zajęcie kroku wybiera jednego wykonawcę.
  if (doc.status === "paid") {
    const earn = doc.loyalty?.earn?.status;
    if (earn === "retry" || earn === "pending") await runAfterResponse("reservations:earn", () => earnForPurchase(id));
    const mail = doc.ticketEmail?.status;
    if (mail === "retry" || mail === "sending") await runAfterResponse("reservations:mail", () => sendTicketEmail(id));
  }

  const now = new Date();
  const status = doc.status === "held" && doc.expiresAt <= now ? "expired" : doc.status;
  // Jawna lista pól — nic z dokumentu nie wycieka przypadkiem.
  return {
    reservationId: doc._id.toHexString(),
    eventId: doc.eventId,
    seatId: doc.seatId,
    customerName: doc.customerName,
    status,
    amount: doc.amount ?? event.price,
    expiresAt: doc.expiresAt.toISOString(),
    serverNow: now.toISOString(),
    ...(status === "paid" && doc.code ? { code: doc.code } : {}),
    ...pointsFields(doc, event),
    pointsEarned: status === "paid" ? (doc.pointsEarned ?? 0) : null,
    fromWaitlist: typeof doc.waitlistId === "string",
    partnerSale: doc.partner?.channel === "api",
    event,
  };
}

/** [E3] pointsUsed i cardAmount — rezerwacje bez tych pól (Etap II, przed „Zapłać”) to 0 i pełna cena. */
function pointsFields(doc: Pick<Reservation, "amount" | "pointsUsed" | "cardAmount">, event: TrainEvent) {
  const amount = doc.amount ?? event.price;
  const pointsUsed = doc.pointsUsed ?? 0;
  return { pointsUsed, cardAmount: doc.cardAmount ?? amount - pointsUsed };
}

/** GET /api/tickets/:code — tylko opłacone bilety; pokazuje imię, bez e-maila (Z11). */
export async function getTicketByCode(code: string): Promise<TicketResponse | null> {
  const normalized = normalizeTicketCode(code);
  if (!normalized) return null;
  const reservations = await reservationsCollection();
  const doc = await reservations.findOne(
    { code: normalized, status: "paid" },
    { projection: { email: 0 } },
  );
  if (!doc?.code) return null;
  const event = await getEvent(doc.eventId);
  if (!event) return null;

  return {
    code: doc.code,
    seatId: doc.seatId,
    customerName: doc.customerName,
    amount: doc.amount ?? event.price,
    paidAt: (doc.paidAt ?? doc.createdAt).toISOString(),
    ...pointsFields(doc, event),
    pointsEarned: doc.pointsEarned ?? 0,
    event,
  };
}

// --- Etap II: płatności (CONTRACT.md §3, §6) ---

export type LegacyPurchaseResult =
  | { ok: true; code: string }
  | { ok: false; error: "RESERVATION_NOT_FOUND" | "RESERVATION_EXPIRED" | "PAYMENT_REQUIRED" };

/**
 * POST /api/reservations/:id/purchase po Etapie II (D5): bilet tylko dla opłaconej rezerwacji.
 * Nie zmienia stanu — biletu bez płatności nie da się już dostać.
 */
export async function getLegacyPurchase(id: string): Promise<LegacyPurchaseResult> {
  if (!isReservationId(id)) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  const reservations = await reservationsCollection();
  const doc = await reservations.findOne({ _id: new ObjectId(id) }, { projection: { status: 1, code: 1, expiresAt: 1 } });
  if (!doc) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  if (doc.status === "paid" && doc.code) return { ok: true, code: doc.code };
  if (doc.status === "expired" || doc.expiresAt <= new Date()) return { ok: false, error: "RESERVATION_EXPIRED" };
  return { ok: false, error: "PAYMENT_REQUIRED" };
}

export type CheckoutCandidate =
  | { ok: true; reservation: Reservation; event: TrainEvent }
  | { ok: false; error: "RESERVATION_NOT_FOUND" | "RESERVATION_EXPIRED" | "ALREADY_PAID" };

/** Rezerwacja, którą można opłacić: held i jeszcze ważna. Pełny dokument — checkout potrzebuje e-maila i payment. */
export async function getCheckoutCandidate(id: string): Promise<CheckoutCandidate> {
  if (!isReservationId(id)) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  const reservations = await reservationsCollection();
  const reservation = await reservations.findOne({ _id: new ObjectId(id) });
  if (!reservation) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  if (reservation.status === "paid") return { ok: false, error: "ALREADY_PAID" };
  if (reservation.status === "expired" || reservation.expiresAt <= new Date()) {
    return { ok: false, error: "RESERVATION_EXPIRED" };
  }
  const event = await getEvent(reservation.eventId);
  if (!event) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  return { ok: true, reservation, event };
}

/**
 * Zapisuje sesję Stripe atomowo i tylko raz: rezerwacja held bez sesji (§6). Przy równoległych
 * „Zapłać” wygrywa pierwszy zapis, a klucz idempotencji daje wszystkim tę samą sesję (D9).
 * [E3] Z punktami: tylko gdy pobranie tej samej liczby punktów jest już zrobione (spend: done).
 * Bez punktów: zapisuje pointsUsed 0 i cardAmount = amount, ale nie nadpisuje punktów już ustalonych.
 */
export async function saveCheckoutSession(
  id: string,
  session: { sessionId: string; url: string; pointsUsed: number; cardAmount: number },
): Promise<void> {
  if (!isReservationId(id)) return;
  const reservations = await reservationsCollection();
  const payment = { sessionId: session.sessionId, url: session.url, createdAt: new Date() };
  if (session.pointsUsed > 0) {
    await reservations.updateOne(
      {
        _id: new ObjectId(id),
        status: "held",
        "payment.sessionId": { $exists: false },
        pointsUsed: session.pointsUsed,
        "loyalty.spend.status": "done",
      },
      { $set: { payment } },
    );
    return;
  }
  await reservations.updateOne(
    {
      _id: new ObjectId(id),
      status: "held",
      "payment.sessionId": { $exists: false },
      $or: [{ pointsUsed: { $exists: false } }, { pointsUsed: 0 }],
    },
    { $set: { payment, pointsUsed: 0, cardAmount: session.cardAmount } },
  );
}

// --- Etap III: punkty przy „Zapłać” (CONTRACT.md §3 [E3], §6) ---

export type ClaimPointsSpendResult =
  /** alreadySpent: te punkty już zeszły z karty (np. Stripe padł po pobraniu) — nie pobieraj drugi raz. */
  | { ok: true; reservation: Reservation; alreadySpent: boolean }
  | {
      ok: false;
      error: "RESERVATION_NOT_FOUND" | "RESERVATION_EXPIRED" | "ALREADY_PAID" | "POINTS_LOCKED" | "SPEND_IN_PROGRESS";
      pointsUsed?: number;
    };

/**
 * Atomowe zajęcie loyalty.spend (krok 4 checkoutu): zapisuje pointsUsed i cardAmount, spend: pending.
 * Wygrywa jeden — tylko on woła Voucherify (Z38). Przegrany z tą samą liczbą punktów dostaje
 * SPEND_IN_PROGRESS (czeka na url), z inną — POINTS_LOCKED (D16).
 */
export async function claimPointsSpend(id: string, points: number): Promise<ClaimPointsSpendResult> {
  // Walidację points (całkowita, ≤ połowa ceny) robi checkout; tu tylko bezpiecznik przed złym cardAmount.
  if (!Number.isSafeInteger(points) || points <= 0) throw new Error(`claimPointsSpend: zła liczba punktów ${points}.`);
  if (!isReservationId(id)) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  const reservations = await reservationsCollection();
  const _id = new ObjectId(id);
  const now = new Date();
  const claimed = await reservations.findOneAndUpdate(
    {
      _id,
      status: "held",
      active: true,
      expiresAt: { $gt: now },
      "payment.sessionId": { $exists: false },
      $or: [
        { "loyalty.spend": { $exists: false } },
        { "loyalty.spend.status": { $in: ["retry", "failed"] } },
        // Przerwane pobranie tej samej liczby punktów (Z54) — applyPoints najpierw sprawdzi po reason.
        { "loyalty.spend.status": "pending", "loyalty.spend.at": { $lt: new Date(now.getTime() - STALE_SPEND_MS) }, pointsUsed: points },
      ],
    },
    [
      {
        $set: {
          pointsUsed: points,
          cardAmount: { $subtract: ["$amount", points] },
          "loyalty.spend": {
            status: "pending",
            points,
            at: now,
            attempts: { $add: [{ $ifNull: ["$loyalty.spend.attempts", 0] }, 1] },
          },
        },
      },
    ],
    { returnDocument: "after" },
  );
  if (claimed) return { ok: true, reservation: claimed, alreadySpent: false };

  const doc = await reservations.findOne({ _id });
  if (!doc) return { ok: false, error: "RESERVATION_NOT_FOUND" };
  if (doc.status === "paid") return { ok: false, error: "ALREADY_PAID" };
  if (doc.status === "expired" || doc.expiresAt <= now || !doc.active) return { ok: false, error: "RESERVATION_EXPIRED" };
  const used = doc.pointsUsed ?? 0;
  if (used !== points) return { ok: false, error: "POINTS_LOCKED", pointsUsed: used };
  if (doc.loyalty?.spend?.status === "done") return { ok: true, reservation: doc, alreadySpent: true };
  return { ok: false, error: "SPEND_IN_PROGRESS", pointsUsed: used };
}

/** Koniec pobrania punktów: done zostawia pointsUsed; retry i failed je czyszczą (klient może wybrać inaczej). */
export async function finishPointsSpend(id: string, status: "done" | "retry" | "failed"): Promise<void> {
  if (!isReservationId(id)) return;
  const reservations = await reservationsCollection();
  const set = { "loyalty.spend.status": status, "loyalty.spend.at": new Date() };
  await reservations.updateOne(
    { _id: new ObjectId(id), "loyalty.spend.status": "pending" },
    status === "done" ? { $set: set } : { $set: set, $unset: { pointsUsed: "", cardAmount: "" } },
  );
}
