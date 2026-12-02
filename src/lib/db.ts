// Połączenie z MongoDB — jeden klient na proces (Z18).
import { MongoClient, MongoServerError, type Db } from "mongodb";

type MongoCache = {
  client: MongoClient | null;
  db: Promise<Db> | null;
  indexes: Promise<void> | null;
};

const globalForMongo = globalThis as typeof globalThis & { __mongo?: MongoCache };
const cache: MongoCache = (globalForMongo.__mongo ??= { client: null, db: null, indexes: null });

export async function getDb(): Promise<Db> {
  if (!cache.db) {
    cache.db = connect().catch((err) => {
      // Nie trzymaj nieudanego połączenia — następne żądanie spróbuje ponownie.
      cache.db = null;
      cache.client = null;
      throw err;
    });
  }
  return cache.db;
}

async function connect(): Promise<Db> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("Brak MONGODB_URI — skopiuj .env.example do .env.local i uzupełnij.");
  }
  const client = new MongoClient(uri, { maxPoolSize: 10, serverSelectionTimeoutMS: 5000 });
  await client.connect();
  cache.client = client;
  const db = client.db(process.env.MONGODB_DB || "pociag");
  await ensureIndexesOnce(db);
  return db;
}

function ensureIndexesOnce(db: Db): Promise<void> {
  cache.indexes ??= ensureIndexes(db).catch((err) => {
    cache.indexes = null;
    throw err;
  });
  return cache.indexes;
}

export const RESERVATIONS_COLLECTION = "reservations";
export const STRIPE_EVENTS_COLLECTION = "stripe_events";
export const LOYALTY_MEMBERS_COLLECTION = "loyalty_members";
/** [E4] Lista oczekujących, licznik kolejności i blokada kursu, log webhooków Resend (§2). */
export const WAITLIST_COLLECTION = "waitlist";
export const WAITLIST_STATE_COLLECTION = "waitlist_state";
export const RESEND_EVENTS_COLLECTION = "resend_events";

/** E11000: naruszenie unikalnego indeksu. */
export function isDuplicateKeyError(err: unknown): boolean {
  return err instanceof MongoServerError && err.code === 11000;
}

/**
 * Indeksy kolekcji reservations, [E4] waitlist i resend_events — CONTRACT.md §2. Idempotentne (createIndexes z tymi samymi
 * opcjami nic nie zmienia). Woła je getDb() raz na połączenie, przed pierwszym zapytaniem.
 * Uwaga: drop() kolekcji usuwa też indeksy — do czyszczenia używaj deleteMany({}).
 */
export async function ensureIndexes(db: Db): Promise<void> {
  await db.collection(RESERVATIONS_COLLECTION).createIndexes([
    // Ochrona przed podwójną rezerwacją (Z1): jedno aktywne miejsce na kurs.
    {
      key: { eventId: 1, seatId: 1 },
      name: "uniq_active_seat",
      unique: true,
      partialFilterExpression: { active: true },
    },
    // Kody biletów unikalne; rezerwacje bez kodu (null) nie wchodzą do indeksu.
    {
      key: { code: 1 },
      name: "uniq_code",
      unique: true,
      partialFilterExpression: { code: { $type: "string" } },
    },
    // takenSeats i releaseExpired dla kursu.
    { key: { eventId: 1, active: 1 }, name: "event_active" },
    // Sesja Stripe → rezerwacja (stripe_events ma unikalne _id, nie potrzebuje indeksów).
    { key: { "payment.sessionId": 1 }, name: "payment_session" },
    // [E3] Zwroty punktów dla e-maila, dzienny cron, naliczenia do ponowienia (§2).
    { key: { email: 1, "loyalty.spend.status": 1 }, name: "email_loyalty_spend" },
    { key: { "loyalty.spend.status": 1, expiresAt: 1 }, name: "loyalty_spend_expires" },
    { key: { status: 1, "loyalty.earn.status": 1 }, name: "status_loyalty_earn" },
    // [E4] Dwa przebiegi kolejki nie zrobią dwóch rezerwacji dla jednego zapisu (Z57, Z70).
    {
      key: { waitlistId: 1 },
      name: "uniq_waitlist_id",
      unique: true,
      partialFilterExpression: { waitlistId: { $type: "string" } },
    },
    // [E4] Webhook Resend szuka maila z biletem po id z Resend.
    {
      key: { "ticketEmail.resendId": 1 },
      name: "ticket_email_resend_id",
      partialFilterExpression: { "ticketEmail.resendId": { $type: "string" } },
    },
  ]);

  // [E4] Lista oczekujących (§2).
  await db.collection(WAITLIST_COLLECTION).createIndexes([
    // Jeden aktywny zapis e-maila na kurs (Z60).
    {
      key: { eventId: 1, email: 1 },
      name: "uniq_active_email",
      unique: true,
      partialFilterExpression: { active: true },
    },
    // Kolejność na kursie nigdy się nie powtarza (Z58).
    { key: { eventId: 1, seq: 1 }, name: "uniq_event_seq", unique: true },
    // Pierwsza osoba w kolejce i pozycja.
    { key: { eventId: 1, status: 1, seq: 1 }, name: "event_status_seq" },
    // Zegar szuka kursów z kolejką.
    { key: { active: 1, eventId: 1 }, name: "active_event" },
    // Webhook Resend szuka maila z ofertą.
    {
      key: { "offerEmail.resendId": 1 },
      name: "offer_email_resend_id",
      partialFilterExpression: { "offerEmail.resendId": { $type: "string" } },
    },
  ]);

  // [E4] Odbicie, które przyszło przed zapisaniem resendId (unmatched, Z67).
  await db.collection(RESEND_EVENTS_COLLECTION).createIndexes([{ key: { emailId: 1 }, name: "email_id" }]);

  // loyalty_members i waitlist_state: wystarczy unikalne _id (e-mail / eventId).
}

/** Do skryptów (seed, reset, testy) — zamyka połączenie, żeby proces mógł się zakończyć. */
export async function closeDb(): Promise<void> {
  await cache.client?.close();
  cache.client = null;
  cache.db = null;
  cache.indexes = null;
}
