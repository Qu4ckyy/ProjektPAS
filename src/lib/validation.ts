// Walidacja wejścia z sieci — CONTRACT.md §3, §7 (Z6, Z7). Czyste funkcje, bez bazy.
import { TICKET_CODE_REGEX, type CreateReservationBody, type JoinWaitlistBody } from "@/lib/types";

export type Validation<T> = { ok: true; value: T } | { ok: false; message: string };

/** Body większe niż 10 kB → 400 (CONTRACT.md §3). */
export const MAX_BODY_BYTES = 10 * 1024;

export const FIELD_LIMITS = { eventId: 100, seatId: 100, customerName: 100, email: 254 } as const;

type Field = keyof typeof FIELD_LIMITS;

const FIELDS = Object.keys(FIELD_LIMITS) as Field[];

const FIELD_LABELS: Record<Field, string> = {
  eventId: "eventId (kurs)",
  seatId: "seatId (miejsce)",
  customerName: "customerName (imię i nazwisko)",
  email: "email (adres e-mail)",
};

/**
 * Rozsądny e-mail: znaki dozwolone w części lokalnej, domena z etykiet 1–63 znaków
 * i literowa końcówka (np. .pl). Długość sprawdzamy przed regexem.
 */
const EMAIL_REGEX =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,63}$/;

/** Znaki sterujące (\n, \t, \0…) nie mają czego szukać w imieniu na bilecie. */
const CONTROL_CHARS = /\p{Cc}/u;

/**
 * reservationId: dokładnie 24 znaki hex, małe litery — CONTRACT.md §3.
 * Nie ObjectId.isValid (przepuszcza dowolne 12 znaków). Ten sam wzorzec co RESERVATION_ID_REGEX w types.ts.
 */
const RESERVATION_ID_PATTERN = /^[0-9a-f]{24}$/;

/** Dłuższego „kodu” nawet nie normalizujemy. */
const MAX_CODE_INPUT_LENGTH = 64;

const INVALID_JSON: Validation<never> = { ok: false, message: "Nieprawidłowy JSON w treści żądania." };

/**
 * Czyta body jako bajty z limitem rozmiaru. Nie ufa nagłówkowi Content-Length (może go nie być
 * albo kłamać) — liczy bajty przy czytaniu i przerywa po przekroczeniu limitu.
 */
export async function readBodyBytes(req: Request, maxBytes: number): Promise<Validation<Uint8Array>> {
  const tooLarge: Validation<never> = {
    ok: false,
    message: `Treść żądania jest za duża (maksymalnie ${maxBytes / 1024} kB).`,
  };
  const declared = Number(req.headers.get("content-length"));
  if (declared > maxBytes) return tooLarge;
  if (!req.body) return { ok: true, value: new Uint8Array() };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return tooLarge;
      }
      chunks.push(value);
    }
  } catch {
    // Klient zerwał połączenie w trakcie wysyłania.
    return { ok: false, message: "Nie udało się odczytać treści żądania." };
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: bytes };
}

/**
 * Czyta body jako JSON z limitem rozmiaru.
 * Content-Type nie jest wymagany (curl -d wysyła application/x-www-form-urlencoded).
 */
export async function readJsonBody(req: Request, maxBytes: number = MAX_BODY_BYTES): Promise<Validation<unknown>> {
  const body = await readBodyBytes(req, maxBytes);
  if (!body.ok) return body;
  try {
    // fatal: niepoprawne UTF-8 to błąd, a nie ciche znaki zastępcze.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body.value);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return INVALID_JSON;
  }
}

/** Klient = e-mail po trim i małymi literami (D13). Ten sam wzór w rezerwacji, saldzie i Voucherify (Z52). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Obiekt JSON (nie tablica, nie null) — inaczej komunikat z listą oczekiwanych pól. */
function asRecord(body: unknown, expected: string): Validation<Record<string, unknown>> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: `Oczekiwano obiektu JSON z polami ${expected}.` };
  }
  return { ok: true, value: body as Record<string, unknown> };
}

/**
 * Jedno pole tekstowe: musi być stringiem (typeof — blokuje {"$ne": null}), po trim niepuste
 * i w limicie długości. Zwraca wartość po trim.
 */
function readTextField(record: Record<string, unknown>, field: Field): Validation<string> {
  const raw = Object.hasOwn(record, field) ? record[field] : undefined;
  const label = FIELD_LABELS[field];
  if (typeof raw !== "string") {
    return { ok: false, message: `Pole ${label} jest wymagane i musi być tekstem.` };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, message: `Pole ${label} nie może być puste.` };
  }
  if (trimmed.length > FIELD_LIMITS[field]) {
    return { ok: false, message: `Pole ${label} może mieć najwyżej ${FIELD_LIMITS[field]} znaków.` };
  }
  return { ok: true, value: trimmed };
}

/**
 * Wspólne zasady osoby w rezerwacji i na liście oczekujących ([E4] D23): imię bez znaków sterujących,
 * e-mail z regexu, po normalizacji D13. Wejście już po readTextField (stringi po trim, w limicie).
 */
function checkPerson<T extends JoinWaitlistBody>(value: T): Validation<T> {
  if (CONTROL_CHARS.test(value.customerName)) {
    return { ok: false, message: "Imię i nazwisko zawiera niedozwolone znaki." };
  }
  if (!EMAIL_REGEX.test(value.email)) {
    return { ok: false, message: "Nieprawidłowy adres e-mail." };
  }
  return { ok: true, value: { ...value, email: normalizeEmail(value.email) } };
}

/** Czyta podane pola po kolei — pierwszy błąd wygrywa. Zwraca tylko te pola, reszta body jest ignorowana. */
function readTextFields<K extends Field>(record: Record<string, unknown>, fields: readonly K[]): Validation<Record<K, string>> {
  const value = {} as Record<K, string>;
  for (const field of fields) {
    const result = readTextField(record, field);
    if (!result.ok) return result;
    value[field] = result.value;
  }
  return { ok: true, value };
}

/**
 * Body POST /api/reservations. Każde pole musi być stringiem, po trim niepuste i w limicie długości.
 * Zwraca tylko 4 znane pola — reszta jest ignorowana. E-mail wraca małymi literami: tak go
 * zapisujemy i tak porównujemy powtórzone żądania (D6).
 */
export function validateReservationBody(body: unknown): Validation<CreateReservationBody> {
  const record = asRecord(body, "eventId, seatId, customerName, email");
  if (!record.ok) return record;
  const fields = readTextFields(record.value, FIELDS);
  if (!fields.ok) return fields;
  return checkPerson(fields.value);
}

const WAITLIST_FIELDS = ["customerName", "email"] as const satisfies readonly Field[];

/**
 * [E4] Body POST /api/events/:id/waitlist: te same zasady i komunikaty co rezerwacja (§3 „Zapis”, krok 2),
 * e-mail po normalizacji D13 — to klucz zapisu na kursie (Z60).
 */
export function validateWaitlistBody(body: unknown): Validation<JoinWaitlistBody> {
  const record = asRecord(body, "customerName, email");
  if (!record.ok) return record;
  const fields = readTextFields(record.value, WAITLIST_FIELDS);
  if (!fields.ok) return fields;
  return checkPerson(fields.value);
}

/**
 * [E3] E-mail z query (GET /api/loyalty): ten sam regex i limit co w rezerwacji, po trim
 * i małymi literami — to identyfikator klienta w Voucherify (D13).
 */
export function validateEmail(raw: unknown): Validation<string> {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, message: "Podaj adres e-mail." };
  }
  const email = raw.trim();
  if (email.length > FIELD_LIMITS.email || !EMAIL_REGEX.test(email)) {
    return { ok: false, message: "Nieprawidłowy adres e-mail." };
  }
  return { ok: true, value: normalizeEmail(email) };
}

/** Czy :id z URL wygląda jak reservationId. Zły format → 404 bez zapytania do bazy (Z7). */
export function isReservationId(id: unknown): id is string {
  return typeof id === "string" && RESERVATION_ID_PATTERN.test(id);
}

/** Kod biletu z URL: trim + wielkie litery + format XXXX-XXXX. Zły format → null (Z7, Z10). */
export function normalizeTicketCode(code: unknown): string | null {
  if (typeof code !== "string" || code.length > MAX_CODE_INPUT_LENGTH) return null;
  const normalized = code.trim().toUpperCase();
  return TICKET_CODE_REGEX.test(normalized) ? normalized : null;
}
