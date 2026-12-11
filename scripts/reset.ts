// Czyści rezerwacje, log zdarzeń Stripe i liczniki limitu, wgrywa kursy od nowa — przed demem, po ataku (Z19).
// Użycie: npm run reset -- --yes          (baza z MONGODB_DB w .env.local)
//         npm run reset -- --yes --prod   (wymagane dla bazy produkcyjnej "pociag")
// deleteMany, NIE drop(): drop() kasuje też indeksy, w tym unikalny indeks chroniący przed
// podwójną rezerwacją (Z1), a działający serwer zakłada je tylko raz na połączenie. To samo dotyczy
// indeksu TTL w rate_limits (bez niego liczniki przestałyby same wygasać).
// Uwaga: płatność za sesję Stripe, której rezerwacja zniknęła z bazy, nie dostaje automatycznego zwrotu
// — nie resetuj, gdy ktoś jest w trakcie płatności (skrypt ostrzega).
// [E3] Salda punktów żyją w Voucherify i reset ich nie rusza; loyalty_members to tylko pamięć podręczna
// (mapa e-mail → karta, blokady, blokada po 429) — czyścimy ją. Punkty pobrane za nieopłacone rezerwacje,
// których zwrot jeszcze nie przeszedł, po resecie już nie wrócą (skrypt ostrzega).
// [E4] Czyści też listę oczekujących (waitlist), liczniki i blokady kolejek (waitlist_state) i log webhooków
// Resend (resend_events).
// [E5] Czyści idempotencję, webhooki, zdarzenia i dostawy partnerów; kolekcja partners (klucze) zostaje (D47).
import { config } from "dotenv";
import { sampleEvents } from "../src/data/events";
import {
  closeDb,
  ensureIndexes,
  getDb,
  LOYALTY_MEMBERS_COLLECTION,
  PARTNER_EVENTS_COLLECTION,
  PARTNERS_COLLECTION,
  PARTNER_IDEMPOTENCY_COLLECTION,
  PARTNER_WEBHOOKS_COLLECTION,
  RESEND_EVENTS_COLLECTION,
  RESERVATIONS_COLLECTION,
  STRIPE_EVENTS_COLLECTION,
  WAITLIST_COLLECTION,
  WAITLIST_STATE_COLLECTION,
  WEBHOOK_DELIVERIES_COLLECTION,
} from "../src/lib/db";
import { EVENTS_COLLECTION } from "../src/lib/events";
import { RATE_LIMITS_COLLECTION } from "../src/lib/rateLimit";
import type { TrainEvent } from "../src/lib/types";

config({ path: ".env.local", quiet: true });

const PROD_DB = "pociag";

async function main() {
  const args = process.argv.slice(2);
  const db = await getDb();
  console.log(`Baza: ${db.databaseName}`);

  if (!args.includes("--yes")) {
    console.log("Nic nie usunięto. Dodaj --yes, żeby skasować wszystkie rezerwacje w tej bazie.");
    process.exitCode = 1;
    return;
  }
  if (db.databaseName === PROD_DB && !args.includes("--prod")) {
    console.log(`To baza produkcyjna "${PROD_DB}". Dodaj też --prod, jeśli naprawdę chcesz ją wyczyścić.`);
    process.exitCode = 1;
    return;
  }

  // Sesje Stripe żyją 24 h: nieopłacona rezerwacja z sesją może jeszcze zostać opłacona.
  const openPayments = await db.collection(RESERVATIONS_COLLECTION).countDocuments({
    status: { $ne: "paid" },
    "payment.sessionId": { $exists: true },
    createdAt: { $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
  });
  if (openPayments > 0) {
    console.log(
      `UWAGA: ${openPayments} nieopłaconych rezerwacji z otwartą sesją Stripe (< 24 h). ` +
        "Jeśli ktoś je teraz opłaci, nie dostanie automatycznego zwrotu — zwróć ręcznie w panelu Stripe.",
    );
  }

  // [E3] Pobrane punkty bez zakończonego zwrotu — po usunięciu rezerwacji nikt ich nie odda (D17).
  const pendingPointRefunds = await db.collection(RESERVATIONS_COLLECTION).countDocuments({
    status: { $ne: "paid" },
    "loyalty.spend.status": "done",
    "loyalty.refund.status": { $ne: "done" },
  });
  if (pendingPointRefunds > 0) {
    console.log(
      `UWAGA: ${pendingPointRefunds} nieopłaconych rezerwacji z pobranymi punktami bez zwrotu. ` +
        "Po resecie punkty nie wrócą same — przed resetem wywołaj /api/cron/settle albo oddaj je w panelu Voucherify.",
    );
  }

  // [E4] Oferty w trakcie: ktoś z kolejki dostał miejsce i może właśnie płacić — po resecie jego rezerwacja
  // zniknie, a płatność nie dostanie automatycznego zwrotu (jak przy otwartych sesjach Stripe wyżej).
  const openOffers = await db.collection(WAITLIST_COLLECTION).countDocuments({
    status: "offered",
    offerExpiresAt: { $gt: new Date() },
  });
  if (openOffers > 0) {
    console.log(
      `UWAGA: ${openOffers} ofert z listy oczekujących w trakcie (offered, ważne). Te osoby dostały mail z linkiem ` +
        "do zapłaty — po resecie link prowadzi donikąd. Poczekaj, aż oferty wygasną (TTL), albo uprzedź te osoby.",
    );
  }

  const { deletedCount } = await db.collection(RESERVATIONS_COLLECTION).deleteMany({});
  console.log(`Usunięte rezerwacje: ${deletedCount}`);
  const stripeEvents = await db.collection(STRIPE_EVENTS_COLLECTION).deleteMany({});
  console.log(`Usunięte zdarzenia Stripe (log): ${stripeEvents.deletedCount}`);
  const rateLimits = await db.collection(RATE_LIMITS_COLLECTION).deleteMany({});
  console.log(`Usunięte liczniki limitu ruchu: ${rateLimits.deletedCount}`);
  const members = await db.collection(LOYALTY_MEMBERS_COLLECTION).deleteMany({});
  console.log(`Usunięta pamięć podręczna punktów (loyalty_members): ${members.deletedCount} — salda w Voucherify bez zmian.`);

  const waitlist = await db.collection(WAITLIST_COLLECTION).deleteMany({});
  console.log(`Usunięte zapisy z listy oczekujących: ${waitlist.deletedCount}`);
  const waitlistState = await db.collection(WAITLIST_STATE_COLLECTION).deleteMany({});
  console.log(`Usunięte liczniki i blokady kolejek (waitlist_state): ${waitlistState.deletedCount}`);
  const resendEvents = await db.collection(RESEND_EVENTS_COLLECTION).deleteMany({});
  console.log(`Usunięte zdarzenia Resend (log): ${resendEvents.deletedCount}`);

  // [E5] Partnerzy (klucze) zostają (D47) — reset nie unieważnia kluczy przekazanych CEO.
  // Czyścimy idempotencję, webhooki, outbox zdarzeń i dostawy.
  for (const [collection, label] of [
    [PARTNER_IDEMPOTENCY_COLLECTION, "wpisy Idempotency-Key"],
    [PARTNER_WEBHOOKS_COLLECTION, "webhooki partnerów"],
    [PARTNER_EVENTS_COLLECTION, "zdarzenia partnerów (outbox)"],
    [WEBHOOK_DELIVERIES_COLLECTION, "dostawy webhooków"],
  ] as const) {
    const { deletedCount: count } = await db.collection(collection).deleteMany({});
    console.log(`Usunięte ${label}: ${count}`);
  }
  const keptPartners = await db.collection(PARTNERS_COLLECTION).countDocuments();
  console.log(`Zachowani partnerzy (klucze API, D47): ${keptPartners}`);

  await ensureIndexes(db);
  console.log("Indeksy rezerwacji, listy oczekujących i partnerów: OK");

  const events = db.collection<TrainEvent>(EVENTS_COLLECTION);
  for (const event of sampleEvents) await events.replaceOne({ _id: event._id }, event, { upsert: true });
  console.log(`Kursy: ${sampleEvents.length} wgrane od nowa.`);
}

main()
  .catch((err) => {
    console.error("Reset nie powiódł się:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(closeDb);
