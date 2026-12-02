// Typy wspólne dla wszystkich kart — CONTRACT.md §2, §3, §4.
import type { ObjectId } from "mongodb";

export type Wagon = { number: number; seats: number };

export type TrainEvent = {
  _id: string;
  title: string;
  startsAt: string; // ISO 8601 UTC (odjazd)
  seats: string[];
  price: number; // cena miejsca w groszach (np. 8900 = 89,00 zł)
  trainNumber: string;
  from: string;
  to: string;
  arrivesAt: string; // ISO 8601 UTC (przyjazd)
  wagons: Wagon[];
};

export type ReservationStatus = "held" | "paid" | "expired";

export type RefundReason = "late" | "duplicate" | "amount_mismatch" | "not_held";

export type ReservationPayment = {
  sessionId: string; // Stripe Checkout Session, "cs_test_..."
  url: string;
  createdAt: Date;
  paymentIntentId?: string;
  refunds?: { sessionId: string; refundId: string | null; reason: RefundReason; at: Date }[];
};

export type Reservation = {
  _id: ObjectId;
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
  amount: number; // grosze, zapisane w chwili rezerwacji
  code: string | null;
  status: ReservationStatus;
  active: boolean;
  createdAt: Date;
  expiresAt: Date;
  paidAt?: Date;
  payment?: ReservationPayment;
  pointsUsed?: number; // [E3] ustalane przy pierwszym „Zapłać” (D16)
  cardAmount?: number; // [E3] amount − pointsUsed — kwota sesji Stripe
  pointsEarned?: number; // [E3] floor(cardAmount / 100) × 10, przy przyjęciu płatności (D18)
  loyalty?: ReservationLoyalty;
  ticketEmail?: TicketEmail;
  waitlistId?: string; // [E4] oferta z listy oczekujących (D25); unikalne — jeden zapis = najwyżej jedna rezerwacja
};

// --- [E3] Punkty i mail (§2) ---

/** Krok operacji w Voucherify: zajęty atomowo (pending), potem done / retry / failed. */
export type LoyaltyStep = {
  status: "pending" | "done" | "retry" | "failed";
  points: number;
  at: Date;
  attempts: number;
};

export type ReservationLoyalty = {
  spend?: LoyaltyStep; // pobranie pointsUsed (karta B)
  refund?: LoyaltyStep; // zwrot pointsUsed za nieopłaconą rezerwację (D17)
  earn?: LoyaltyStep; // naliczenie pointsEarned (D18)
};

export type TicketEmail = {
  status: "sending" | "sent" | "retry" | "failed" | "bounced"; // [E4] bounced — webhook Resend, bilet działa dalej
  attempts: number;
  resendId?: string;
  lastError?: string; // tylko do diagnozy, nigdy w API
  at: Date;
};

export type LoyaltyMember = {
  _id: string; // e-mail po trim + lowercase (D13)
  memberId: string | null; // "lmbr_…"; null = sprawdziliśmy, nie ma
  cardId: string | null; // "lcrd_…" w portfelu VOUCHERIFY_CARD_DEFINITION_ID
  status: "creating" | "ready" | "absent";
  welcome?: "pending" | "done";
  balance?: number; // pamięć podręczna (D20)
  balanceAt?: Date;
  spendLockUntil?: Date; // blokada wydawania punktów (Z36)
  checkedAt: Date;
};

// --- [E4] Lista oczekujących (§2) ---

export type WaitlistStatus = "waiting" | "offered" | "done" | "missed" | "left";

export type WaitlistMissedReason = "expired" | "undeliverable" | "departed";

/** Mail z ofertą (karta C) — jak ticketEmail w E3. */
export type OfferEmail = {
  status: "sending" | "sent" | "retry" | "failed" | "bounced";
  attempts: number;
  resendId?: string;
  lastError?: string; // tylko do logów, nigdy w API
  at: Date;
};

export type WaitlistEntry = {
  _id: string; // waitlistId: 32 znaki hex z crypto.randomBytes(16) (D33)
  eventId: string;
  customerName: string;
  email: string; // po trim + lowercase (D13); NIGDY nie wraca w API
  seq: number; // kolejność na kursie z waitlist_state.seq; nigdy się nie zmienia
  status: WaitlistStatus;
  active: boolean; // true dla waiting i offered — w tym samym update co status
  joinedAt: Date;
  updatedAt: Date;
  reservationId?: string; // od offered: rezerwacja oferty (hex ObjectId)
  seatId?: string; // od offered
  offerExpiresAt?: Date; // = expiresAt rezerwacji oferty
  missedReason?: WaitlistMissedReason;
  offerEmail?: OfferEmail;
};

/** Licznik kolejności i blokada przetwarzania kursu (D26). _id = eventId. */
export type WaitlistState = { _id: string; seq: number; lockUntil?: Date };

export type ResendEventOutcome = "offer_undeliverable" | "ticket_bounced" | "unmatched" | "ignored";

/** Log webhooków Resend i ochrona przed podwójnym przetworzeniem. _id = svix-id. */
export type ResendEventLog = {
  _id: string;
  type: string;
  emailId: string | null;
  outcome: ResendEventOutcome;
  receivedAt: Date;
};

/**
 * Minimalny kształt zdarzenia webhooka Resend (D31) — tylko pola, z których korzystamy.
 * Tagi mogą przyjść jako obiekt { name: value } albo tablica [{ name, value }].
 */
export type ResendWebhookEvent = {
  type: string; // "email.bounced", "email.failed", "email.delivered", …
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[];
    tags?: Record<string, string> | { name: string; value: string }[];
  };
};

// --- Body i odpowiedzi API (§3) ---

export type CreateReservationBody = {
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
};

/** [E4] soldOut: każde miejsce zajęte albo ktoś czeka w kolejce (D24). */
export type EventDetailsResponse = { event: TrainEvent; takenSeats: string[]; soldOut: boolean };

export type CreateReservationResponse = { reservationId: string; expiresAt: string; amount: number };

export type CheckoutResponse = { url: string; pointsUsed: number; cardAmount: number };

/** [E3] Body checkoutu: liczy się tylko points (D22). */
export type CheckoutBody = { points?: number };

export type LoyaltyResponse = { email: string; points: number };

export type ReservationPointsResponse = {
  balance: number;
  maxPoints: number;
  pointsUsed: number;
  locked: boolean;
};

export type CronSettleResponse = { refunded: number; earned: number; emails: number };

/** [E4] Body POST /api/events/:id/waitlist. */
export type JoinWaitlistBody = { customerName: string; email: string };

/** [E4] 201 nowy zapis, 200 powtórzony (ten sam waitlistId). position od 1. */
export type JoinWaitlistResponse = { waitlistId: string; position: number };

/** [E4] GET / DELETE /api/waitlist/:id — jawna lista pól, bez e-maila i imienia (Z62). */
export type WaitlistResponse = {
  waitlistId: string;
  eventId: string;
  status: WaitlistStatus;
  position: number | null; // liczba dla waiting, inaczej null
  reservationId?: string; // offered i done
  offerExpiresAt?: string; // offered, ISO
};

export type CronWaitlistResponse = { events: number; offered: number; missed: number; emails: number };

export type PurchaseResponse = { code: string };

export type ReservationResponse = {
  reservationId: string;
  eventId: string;
  seatId: string;
  customerName: string;
  status: ReservationStatus;
  amount: number;
  expiresAt: string;
  serverNow: string;
  code?: string;
  pointsUsed: number; // [E3] 0 bez punktów
  cardAmount: number; // [E3] amount − pointsUsed
  pointsEarned: number | null; // [E3] null przed opłaceniem
  fromWaitlist: boolean; // [E4] oferta z listy oczekujących (D25)
  event: TrainEvent;
};

export type TicketResponse = {
  code: string;
  seatId: string;
  customerName: string;
  amount: number;
  paidAt: string;
  pointsUsed: number;
  cardAmount: number;
  pointsEarned: number;
  event: TrainEvent;
};

// --- Formaty identyfikatorów (§2, §3) ---

/** reservationId: 24 znaki hex, małe litery (jak zwraca API). Nie używaj samego ObjectId.isValid. */
export const RESERVATION_ID_REGEX = /^[0-9a-f]{24}$/;

/** Kod biletu XXXX-XXXX z alfabetu bez 0, 1, I, O. */
export const TICKET_CODE_REGEX = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

/** [E4] waitlistId: 32 znaki hex, małe litery (D33). */
export const WAITLIST_ID_REGEX = /^[0-9a-f]{32}$/;

// --- Błędy (§4) ---

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "INVALID_SEAT"
  | "EVENT_NOT_FOUND"
  | "EVENT_DEPARTED"
  | "SEAT_TAKEN"
  | "RESERVATION_NOT_FOUND"
  | "RESERVATION_EXPIRED"
  | "TICKET_NOT_FOUND"
  | "ALREADY_PAID"
  | "PAYMENT_REQUIRED"
  | "RATE_LIMITED"
  | "INVALID_SIGNATURE"
  | "PAYMENT_UNAVAILABLE"
  | "POINTS_OVER_LIMIT"
  | "INSUFFICIENT_POINTS"
  | "POINTS_LOCKED"
  | "LOYALTY_BUSY"
  | "LOYALTY_UNAVAILABLE"
  | "UNAUTHORIZED"
  | "EVENT_NOT_SOLD_OUT"
  | "WAITLIST_FULL"
  | "WAITLIST_NOT_FOUND"
  | "INTERNAL_ERROR";

/** [E3] Odmowy punktowe mają dodatkowe pole liczbowe (§4). */
export type ApiError = {
  error: ErrorCode;
  message: string;
  maxPoints?: number; // POINTS_OVER_LIMIT
  balance?: number; // INSUFFICIENT_POINTS
  pointsUsed?: number; // POINTS_LOCKED
};
