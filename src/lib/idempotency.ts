// [E5] Idempotency-Key w POST /api/partner/v1/reservations — działa jak w Stripe (CONTRACT.md §0c D39,
// §2 partner_idempotency). Właściciel: Kamil (karta A).
import { createHash } from "node:crypto";
import type { Collection } from "mongodb";
import { getDb, isDuplicateKeyError, PARTNER_IDEMPOTENCY_COLLECTION } from "@/lib/db";
import { partnerError, partnerJson } from "@/lib/errors";
import type { PartnerIdempotencyRecord } from "@/lib/types";

export type IdempotentResult = { status: number; body: unknown };

/** 1–255 znaków ASCII 0x21–0x7E (D39). */
const KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

/** Klucz ważny 24 h (D39) — potem TTL usuwa wpis. */
const KEY_TTL_MS = 24 * 60 * 60 * 1000;

/** Pierwsze żądanie trzyma klucz tyle; po tym czasie (funkcja padła) kolejne może go przejąć. */
const LOCK_MS = 30_000;

/** Ile razy próbujemy zająć klucz, gdy wpis znika między insertem a odczytem (TTL, usunięty pending). */
const MAX_CLAIM_ATTEMPTS = 3;

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/** Zapisujemy tylko 2xx i odmowy 404 / 409 / 410 (D39); 400, 401, 429 i 5xx partner może ponowić. */
export function isStoredStatus(status: number): boolean {
  return (status >= 200 && status < 300) || status === 404 || status === 409 || status === 410;
}

/**
 * Odmowy chwilowe — zależą od innych rezerwacji partnera, a nie od treści tego żądania, i mają minąć.
 * PARTNER_HOLD_LIMIT (D45): /docs radzi „potwierdź albo poczekaj i ponów”. Zapisany pod kluczem dawałby
 * ten sam 409 przez 24 h, choć limit już się zwolnił — więc jak 429 nie trafia do zapisanych odpowiedzi.
 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(["PARTNER_HOLD_LIMIT"]);

function errorCodeOf(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof error?.code === "string" ? error.code : null;
}

/** Czy wynik zapisać pod Idempotency-Key: status z D39 i nie odmowa chwilowa. */
export function isStoredResult(result: IdempotentResult): boolean {
  const code = errorCodeOf(result.body);
  return isStoredStatus(result.status) && !(code !== null && TRANSIENT_CODES.has(code));
}

/** Ta sama struktura z kluczami w stałej kolejności — rekurencyjnie (obiekty w tablicach też). */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonical(record[key])]),
    );
  }
  return value;
}

/**
 * SHA-256 sparsowanego body z posortowanymi kluczami — białe znaki i kolejność pól nie mają znaczenia (D39).
 */
export function requestHash(body: unknown): string {
  return sha256(JSON.stringify(canonical(body)) ?? "null");
}

export type IdempotencyKeyCheck = { ok: true; key: string | null } | { ok: false; response: Response };

/** Nagłówek Idempotency-Key: brak → null (bez idempotencji), zły format → 400 VALIDATION_ERROR. */
export function readIdempotencyKey(req: Request): IdempotencyKeyCheck {
  const raw = req.headers.get("idempotency-key");
  if (raw === null) return { ok: true, key: null };
  if (!KEY_PATTERN.test(raw)) {
    return {
      ok: false,
      response: partnerError(
        400,
        "VALIDATION_ERROR",
        "Nagłówek Idempotency-Key musi mieć 1–255 znaków ASCII bez spacji (0x21–0x7E).",
      ),
    };
  }
  return { ok: true, key: raw };
}

async function idempotencyCollection(): Promise<Collection<PartnerIdempotencyRecord>> {
  return (await getDb()).collection<PartnerIdempotencyRecord>(PARTNER_IDEMPOTENCY_COLLECTION);
}

function replay(record: PartnerIdempotencyRecord): Response {
  const response = record.response!;
  return partnerJson(response.body, response.status, { "Idempotent-Replayed": "true" });
}

/** Wykonanie po zajęciu klucza: wynik zapisany (D39) albo wpis pending usunięty, żeby partner mógł ponowić. */
async function execute(
  collection: Collection<PartnerIdempotencyRecord>,
  _id: string,
  run: () => Promise<IdempotentResult>,
): Promise<Response> {
  let result: IdempotentResult;
  try {
    result = await run();
  } catch (err) {
    await collection.deleteOne({ _id, status: "pending" }).catch(() => {});
    throw err;
  }
  if (isStoredResult(result)) {
    await collection.updateOne(
      { _id, status: "pending" },
      { $set: { status: "done", response: { status: result.status, body: result.body } } },
    );
  } else {
    await collection.deleteOne({ _id, status: "pending" });
  }
  return partnerJson(result.body, result.status);
}

/**
 * Wykonuje run() najwyżej raz na (partner, Idempotency-Key) i odtwarza zapisany wynik przy powtórce (D39):
 * - bez klucza → zwykłe wykonanie (D6),
 * - zajęcie: insertOne pending (lockUntil = teraz + 30 s); E11000 → odczyt wpisu:
 *   inny requestHash → 400 IDEMPOTENCY_KEY_REUSED; done → ta sama odpowiedź + Idempotent-Replayed: true;
 *   pending z ważnym lockUntil → 409 IDEMPOTENCY_IN_PROGRESS z Retry-After: 1;
 *   pending po lockUntil (funkcja padła) → atomowe przejęcie i wykonanie od nowa (D6 odda tę samą rezerwację).
 * Odmowa chwilowa (PARTNER_HOLD_LIMIT) nie jest zapisywana — ponowienie z tym samym kluczem wykona się od nowa.
 * Klucz należy do partnera: _id = "<partnerId>:<sha256(klucz)>" — ten sam klucz u dwóch partnerów to dwa wpisy.
 */
export async function withIdempotency(
  partnerId: string,
  key: string | null,
  body: unknown,
  run: () => Promise<IdempotentResult>,
): Promise<Response> {
  if (key === null) {
    const result = await run();
    return partnerJson(result.body, result.status);
  }
  const collection = await idempotencyCollection();
  const _id = `${partnerId}:${sha256(key)}`;
  const hash = requestHash(body);

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    const now = new Date();
    try {
      await collection.insertOne({
        _id,
        partnerId,
        requestHash: hash,
        status: "pending",
        lockUntil: new Date(now.getTime() + LOCK_MS),
        createdAt: now,
        expiresAt: new Date(now.getTime() + KEY_TTL_MS),
      });
      return execute(collection, _id, run);
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    const existing = await collection.findOne({ _id });
    if (!existing) continue; // Usunięty między insertem a odczytem — próbujemy zająć jeszcze raz.
    if (existing.expiresAt <= now) {
      // Po 24 h klucz nie obowiązuje, nawet jeśli TTL jeszcze go nie sprzątnął.
      await collection.deleteOne({ _id, expiresAt: { $lte: now } });
      continue;
    }
    if (existing.requestHash !== hash) {
      return partnerError(400, "IDEMPOTENCY_KEY_REUSED", "Ten Idempotency-Key był już użyty z inną treścią żądania.");
    }
    if (existing.status === "done" && existing.response) return replay(existing);
    if (existing.lockUntil > now) {
      return partnerError(409, "IDEMPOTENCY_IN_PROGRESS", "Żądanie z tym Idempotency-Key jeszcze się wykonuje.", {
        "Retry-After": "1",
      });
    }
    // Pending po lockUntil — poprzednie wykonanie padło. Przejmuje tylko jeden.
    const taken = await collection.findOneAndUpdate(
      { _id, status: "pending", lockUntil: { $lte: now } },
      { $set: { lockUntil: new Date(now.getTime() + LOCK_MS) } },
    );
    if (taken) return execute(collection, _id, run);
  }
  return partnerError(409, "IDEMPOTENCY_IN_PROGRESS", "Żądanie z tym Idempotency-Key jeszcze się wykonuje.", {
    "Retry-After": "1",
  });
}
