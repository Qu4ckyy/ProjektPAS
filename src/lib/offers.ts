// Miejsce dla pierwszej osoby z kolejki (karta B) — CONTRACT.md §0b D25–D30, §2 „waitlist”, „waitlist_state”,
// §3 „Przebieg kolejki”, „Zamknięcie oferty”, „Zegar”. Właściciel: Eryk.
//
// Kolejkę przesuwa tylko processWaitlist pod blokadą kursu (D26). Każde przejście zapisu jest warunkowe po
// statusie, a unikalne indeksy (miejsce, waitlistId) chronią nawet wtedy, gdy blokada wygaśnie w trakcie (Z57).
import { MongoServerError, ObjectId, type Collection } from "mongodb";
import { runAfterResponse } from "@/lib/after";
import { getReservationTtlSeconds } from "@/lib/config";
import {
  getDb,
  isDuplicateKeyError,
  RESERVATIONS_COLLECTION,
  WAITLIST_COLLECTION,
  WAITLIST_STATE_COLLECTION,
} from "@/lib/db";
import { getEvent, hasDeparted } from "@/lib/events";
import { settleLoyalty } from "@/lib/loyalty";
import { sendOfferEmail } from "@/lib/mail";
import { releaseExpired } from "@/lib/reservations";
import { isReservationId } from "@/lib/validation";
import {
  WAITLIST_ID_REGEX,
  type Reservation,
  type TrainEvent,
  type WaitlistEntry,
  type WaitlistMissedReason,
  type WaitlistState,
} from "@/lib/types";

export type ProcessWaitlistResult = { offered: number; missed: number; done: number; skipped: boolean };

/** D27: miejsce po wygasłej rezerwacji trafia do kolejki dopiero 10 s po expiresAt (okno płatności D8). */
export const OFFER_GRACE_MS = 10_000;

/** Blokada kursu (D26): funkcja, która padła, trzyma ją najwyżej tyle. */
const LOCK_MS = 15_000;

/** Bezpiecznik pętli przydziału — zwykle kroków jest tyle, ile wolnych miejsc i osób. */
const MAX_ASSIGN_STEPS = 200;

type Collections = {
  waitlist: Collection<WaitlistEntry>;
  reservations: Collection<Reservation>;
  state: Collection<WaitlistState>;
};

async function collections(): Promise<Collections> {
  const db = await getDb();
  return {
    waitlist: db.collection<WaitlistEntry>(WAITLIST_COLLECTION),
    reservations: db.collection<Reservation>(RESERVATIONS_COLLECTION),
    state: db.collection<WaitlistState>(WAITLIST_STATE_COLLECTION),
  };
}

// --- Blokada kursu (D26) ---

/**
 * Atomowe przejęcie blokady: brak albo wygasła → lockUntil = teraz + 15 s. Zajęta → null, bez czekania.
 * Zwraca nasz lockUntil — po nim zwalniamy tylko własną blokadę.
 */
async function acquireLock(state: Collection<WaitlistState>, eventId: string): Promise<Date | null> {
  const now = new Date();
  const until = new Date(now.getTime() + LOCK_MS);
  try {
    const doc = await state.findOneAndUpdate(
      { _id: eventId, $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lt: now } }] },
      { $set: { lockUntil: until }, $setOnInsert: { seq: 0 } },
      { upsert: true, returnDocument: "after" },
    );
    return doc ? until : null;
  } catch (err) {
    // Dokument jest, a blokada świeża — upsert próbował wstawić drugi raz ten sam _id.
    if (isDuplicateKeyError(err)) return null;
    throw err;
  }
}

async function releaseLock(state: Collection<WaitlistState>, eventId: string, until: Date): Promise<void> {
  await state.updateOne({ _id: eventId, lockUntil: until }, { $unset: { lockUntil: "" } });
}

// --- Przejścia zapisu ---

/** offered → done / missed / left jednym atomowym update z warunkiem na status (§2). */
async function finishOffer(
  waitlist: Collection<WaitlistEntry>,
  waitlistId: string,
  status: "done" | "missed" | "left",
  missedReason?: WaitlistMissedReason,
): Promise<boolean> {
  const result = await waitlist.updateOne(
    { _id: waitlistId, status: "offered" },
    { $set: { status, active: false, updatedAt: new Date(), ...(missedReason ? { missedReason } : {}) } },
  );
  return result.modifiedCount === 1;
}

function isWaitlistIdDuplicate(err: unknown): boolean {
  return err instanceof MongoServerError && Boolean(err.keyPattern && "waitlistId" in err.keyPattern);
}

/** Rezerwacja oferty: held → expired, active false. Zwraca stan po próbie (null = nie ma rezerwacji). */
async function closeReservation(reservations: Collection<Reservation>, _id: ObjectId): Promise<Reservation | null> {
  const closed = await reservations.findOneAndUpdate(
    { _id, status: "held" },
    { $set: { status: "expired", active: false } },
    { returnDocument: "after" },
  );
  return closed ?? (await reservations.findOne({ _id }));
}

// --- Przebieg kolejki (§3) ---

type RunContext = Collections & {
  eventId: string;
  result: ProcessWaitlistResult;
  /** Zapisy z nową ofertą — mail po zwolnieniu blokady (D29). */
  newOffers: string[];
  /** Rezerwacje ofert z pobranymi punktami do zwrotu (Z71) — po zwolnieniu blokady. */
  toSettle: string[];
};

/** Krok 2: trwające oferty — opłacona → done, nieopłacona i nieważna (D27) → missed (expired). */
async function finishOffers(ctx: RunContext, now: Date): Promise<void> {
  const offers = await ctx.waitlist.find({ eventId: ctx.eventId, status: "offered" }, { projection: { reservationId: 1 } }).toArray();
  for (const offer of offers) {
    const reservation = isReservationId(offer.reservationId)
      ? await ctx.reservations.findOne(
          { _id: new ObjectId(offer.reservationId) },
          { projection: { status: 1, active: 1, expiresAt: 1, loyalty: 1 } },
        )
      : null;
    if (reservation?.status === "paid") {
      if (await finishOffer(ctx.waitlist, offer._id, "done")) ctx.result.done++;
      continue;
    }
    const lapsed =
      !reservation ||
      reservation.status === "expired" ||
      !reservation.active ||
      reservation.expiresAt.getTime() < now.getTime() - OFFER_GRACE_MS;
    if (!lapsed || !(await finishOffer(ctx.waitlist, offer._id, "missed", "expired"))) continue;
    ctx.result.missed++;
    if (reservation?.loyalty?.spend?.status === "done" && offer.reservationId) ctx.toSettle.push(offer.reservationId);
  }
}

/**
 * Krok 2b (Z70): ważne rezerwacje ofert z przerwanych przebiegów. Zapis dalej waiting → kończymy przejście
 * do offered (osoba dostaje mail, zamiast czekać, aż jej własna rezerwacja wygaśnie). Zapis już nie czeka
 * na tę rezerwację (left, missed, inna oferta) → zamykamy ją, żeby oddała miejsce.
 */
async function finishInterruptedOffers(ctx: RunContext, now: Date): Promise<void> {
  const held = await ctx.reservations
    .find(
      { eventId: ctx.eventId, status: "held", active: true, waitlistId: { $type: "string" } },
      { projection: { waitlistId: 1, seatId: 1, expiresAt: 1 } },
    )
    .toArray();
  for (const reservation of held) {
    const reservationId = reservation._id.toHexString();
    const owner = await ctx.waitlist.findOne({ _id: reservation.waitlistId! }, { projection: { status: 1, reservationId: 1 } });
    if (owner?.status === "offered" && owner.reservationId === reservationId) continue;
    if (owner?.status === "waiting" && reservation.expiresAt > now) {
      const offered = await ctx.waitlist.updateOne(
        { _id: owner._id, status: "waiting" },
        {
          $set: {
            status: "offered",
            reservationId,
            seatId: reservation.seatId,
            offerExpiresAt: reservation.expiresAt,
            updatedAt: new Date(),
          },
        },
      );
      if (offered.modifiedCount === 1) ctx.newOffers.push(owner._id);
      continue;
    }
    if (owner?.status === "waiting") continue; // Wygasła — krok 4 zwolni miejsce i da tej osobie nową ofertę.
    await ctx.reservations.updateOne({ _id: reservation._id, status: "held" }, { $set: { status: "expired", active: false } });
  }
}

/** Krok 3: miejsca bez aktywnej rezerwacji, która jest paid albo ma expiresAt > teraz − 10 s (D27), w kolejności kursu. */
async function freeSeats(ctx: RunContext, event: TrainEvent, now: Date): Promise<string[]> {
  const blocked = new Set(
    await ctx.reservations.distinct("seatId", {
      eventId: ctx.eventId,
      active: true,
      $or: [{ status: "paid" }, { expiresAt: { $gt: new Date(now.getTime() - OFFER_GRACE_MS) } }],
    }),
  );
  return event.seats.filter((seatId) => !blocked.has(seatId));
}

type OfferOutcome =
  /** Oferta na to miejsce — przechodzimy do następnego miejsca. */
  | "offered_here"
  /** Dokończony przerwany przebieg: rezerwacja tej osoby jest na innym miejscu, to miejsce nadal wolne (Z70). */
  | "offered_elsewhere"
  /** Miejsce zajęte (E11000 na miejscu) — następne miejsce. */
  | "seat_taken"
  /** Zapis zmienił status albo trzeba spróbować jeszcze raz — następna osoba na to samo miejsce. */
  | "next_person";

/**
 * Krok 4 dla jednej osoby i jednego miejsca: releaseExpired → rezerwacja z waitlistId → waiting → offered.
 * Zamykamy wyłącznie rezerwację wstawioną przez nas — cudzej (zwycięzcy równoległego przebiegu) nie ruszamy.
 */
async function offerSeat(ctx: RunContext, event: TrainEvent, seatId: string, entry: WaitlistEntry): Promise<OfferOutcome> {
  await releaseExpired(ctx.eventId, seatId);
  const createdAt = new Date();
  const fresh: Reservation = {
    _id: new ObjectId(),
    eventId: ctx.eventId,
    seatId,
    customerName: entry.customerName,
    email: entry.email,
    amount: event.price,
    code: null,
    status: "held",
    active: true,
    createdAt,
    // Oferta to zwykła rezerwacja (D25): TTL jak zwykle, najpóźniej do odjazdu (Z72).
    expiresAt: new Date(
      Math.min(createdAt.getTime() + getReservationTtlSeconds() * 1000, new Date(event.startsAt).getTime()),
    ),
    waitlistId: entry._id,
  };

  let reservation = fresh;
  try {
    await ctx.reservations.insertOne(fresh);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    if (!isWaitlistIdDuplicate(err)) return "seat_taken";
    // Rezerwacja tego zapisu już jest — przerwany przebieg (Z70).
    const existing = await ctx.reservations.findOne({ waitlistId: entry._id });
    if (!existing) return "next_person";
    if (existing.status === "paid") {
      // Zapis w waiting z opłaconą rezerwacją nie powinien się zdarzyć — domykamy zgodnie z rezerwacją.
      await ctx.waitlist.updateOne(
        { _id: entry._id, status: "waiting" },
        { $set: { status: "done", active: false, reservationId: existing._id.toHexString(), seatId: existing.seatId, updatedAt: new Date() } },
      );
      return "next_person";
    }
    if (existing.status !== "held" || !existing.active || existing.expiresAt <= new Date()) {
      // Martwa rezerwacja z dawno przerwanego przebiegu — odpinamy ją, żeby osoba dostała ważną ofertę.
      await ctx.reservations.updateOne(
        { _id: existing._id, status: { $ne: "paid" } },
        { $set: { status: "expired", active: false }, $unset: { waitlistId: "" } },
      );
      return "next_person";
    }
    reservation = existing;
  }

  const offered = await ctx.waitlist.updateOne(
    { _id: entry._id, status: "waiting" },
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
    // Zapis zdążył zmienić status (np. left) albo inny przebieg już go przeniósł do offered.
    const current = await ctx.waitlist.findOne({ _id: entry._id }, { projection: { status: 1, reservationId: 1 } });
    const ownedByEntry = current?.status === "offered" && current.reservationId === reservation._id.toHexString();
    if (!ownedByEntry && (reservation === fresh || current?.status !== "offered")) {
      await ctx.reservations.updateOne({ _id: reservation._id, status: "held" }, { $set: { status: "expired", active: false } });
    }
    return "next_person";
  }
  ctx.newOffers.push(entry._id);
  return reservation.seatId === seatId ? "offered_here" : "offered_elsewhere";
}

/** Kroki 1–4 (z 2b) pod blokadą kursu. */
async function runLocked(ctx: RunContext): Promise<void> {
  const now = new Date();
  await finishOffers(ctx, now);

  // 1. Kurs odjechał (albo zniknął z rozkładu) → czekający przepadają (Z72).
  const event = await getEvent(ctx.eventId);
  if (!event || hasDeparted(event, now)) {
    const departed = await ctx.waitlist.updateMany(
      { eventId: ctx.eventId, status: "waiting" },
      { $set: { status: "missed", active: false, missedReason: "departed", updatedAt: now } },
    );
    ctx.result.missed += departed.modifiedCount;
    return;
  }

  await finishInterruptedOffers(ctx, now);

  // 4. Każde wolne miejsce dostaje pierwsza osoba z kolejki (najmniejszy seq, Z58).
  let steps = 0;
  seats: for (const seatId of await freeSeats(ctx, event, now)) {
    while (steps++ < MAX_ASSIGN_STEPS) {
      const next = await ctx.waitlist.findOne({ eventId: ctx.eventId, status: "waiting" }, { sort: { seq: 1 } });
      if (!next) break seats;
      const outcome = await offerSeat(ctx, event, seatId, next);
      if (outcome === "offered_here" || outcome === "seat_taken") continue seats;
    }
    if (steps >= MAX_ASSIGN_STEPS) {
      console.error(`[offers] processWaitlist(${ctx.eventId}): przerwane po ${MAX_ASSIGN_STEPS} krokach.`);
      break;
    }
  }
}

/**
 * Przebieg kolejki kursu (§3, kroki 1–6, D26–D28). Kurs bez aktywnych zapisów kończy się na jednym
 * countDocuments, bez blokady. Blokada zajęta → { skipped: true } od razu. Nigdy nie rzuca (Z75).
 * Maile z ofertą i zwroty punktów idą dopiero po zwolnieniu blokady — mail odbity od razu (D29)
 * woła markOfferUndeliverable → processWaitlist, który inaczej trafiłby w naszą własną blokadę.
 */
export async function processWaitlist(eventId: string): Promise<ProcessWaitlistResult> {
  const result: ProcessWaitlistResult = { offered: 0, missed: 0, done: 0, skipped: false };
  if (typeof eventId !== "string" || !eventId) return result;
  const newOffers: string[] = [];
  const toSettle: string[] = [];
  let lock: { state: Collection<WaitlistState>; until: Date } | null = null;
  try {
    const cols = await collections();
    if ((await cols.waitlist.countDocuments({ eventId, active: true }, { limit: 1 })) === 0) return result;
    const until = await acquireLock(cols.state, eventId);
    if (!until) return { ...result, skipped: true };
    lock = { state: cols.state, until };
    await runLocked({ ...cols, eventId, result, newOffers, toSettle });
  } catch (err) {
    console.error(`[offers] processWaitlist(${eventId}) nie powiódł się:`, err);
    result.skipped = true;
  } finally {
    if (lock) {
      try {
        await releaseLock(lock.state, eventId, lock.until);
      } catch (err) {
        // Blokada i tak wygaśnie po 15 s.
        console.error(`[offers] Nie udało się zwolnić blokady ${eventId}:`, err);
      }
    }
  }

  result.offered = newOffers.length;
  // 5. Mail z ofertą po odpowiedzi (karta C, D29) — sendOfferEmail nigdy nie rzuca.
  for (const waitlistId of newOffers) await runAfterResponse("waitlist:offer", () => sendOfferEmail(waitlistId));
  for (const reservationId of toSettle) {
    try {
      await settleLoyalty({ reservationId });
    } catch (err) {
      console.error(`[offers] Zwrot punktów za ofertę ${reservationId} odłożony (cron):`, err);
    }
  }
  return result;
}

/**
 * Zegar co minutę (Z69): każdy kurs z aktywnymi zapisami (indeks { active, eventId }) przez processWaitlist.
 * Bez kolejek — jedno zapytanie.
 */
export async function processAllWaitlists(): Promise<{ events: number; offered: number; missed: number }> {
  const { waitlist } = await collections();
  const eventIds = (await waitlist.distinct("eventId", { active: true })).filter((id): id is string => typeof id === "string");
  const total = { events: eventIds.length, offered: 0, missed: 0 };
  for (const eventId of eventIds) {
    const result = await processWaitlist(eventId);
    total.offered += result.offered;
    total.missed += result.missed;
  }
  return total;
}

// --- Zamknięcie oferty (§3) ---

/**
 * Najpierw rezerwacja oferty held → expired, active false jednym findOneAndUpdate — od tej chwili
 * acceptPayment jej nie opłaci, a spóźniona płatność dostaje zwrot (D8, Z63). Potem zapis offered → status.
 * Rezerwacja już opłacona → zapis done. Pobrane punkty wracają (Z71). Na końcu miejsce dla następnej osoby.
 */
async function closeOffer(
  waitlistId: string,
  status: "left" | "missed",
  missedReason?: WaitlistMissedReason,
): Promise<"closed" | "done" | "not_offered"> {
  if (typeof waitlistId !== "string" || !WAITLIST_ID_REGEX.test(waitlistId)) return "not_offered";
  const { waitlist, reservations } = await collections();
  const entry = await waitlist.findOne({ _id: waitlistId, status: "offered" });
  if (!entry) return "not_offered";

  let refundPoints = false;
  if (isReservationId(entry.reservationId)) {
    const reservation = await closeReservation(reservations, new ObjectId(entry.reservationId));
    if (reservation?.status === "paid") {
      await finishOffer(waitlist, waitlistId, "done");
      return "done";
    }
    refundPoints = reservation?.loyalty?.spend?.status === "done";
  }

  const closed = await finishOffer(waitlist, waitlistId, status, missedReason);
  if (refundPoints && entry.reservationId) await settleLoyalty({ reservationId: entry.reservationId });
  await processWaitlist(entry.eventId);
  return closed ? "closed" : "not_offered";
}

/**
 * Wypisanie w trakcie oferty (D30, woła karta A przy DELETE): "left" i miejsce dla następnej osoby,
 * "done", gdy rezerwacja zdążyła się opłacić (409 ALREADY_PAID), "not_offered", gdy zapis nie jest offered.
 * Błąd bazy idzie wyżej (DELETE → 500) — klient powtórzy, a zamknięcie jest idempotentne.
 */
export async function cancelOffer(waitlistId: string): Promise<"left" | "done" | "not_offered"> {
  const result = await closeOffer(waitlistId, "left");
  return result === "closed" ? "left" : result;
}

/**
 * Mail z ofertą nie doszedł (D29, woła karta C): oferta → missed (undeliverable), rezerwacja zamknięta,
 * o ile nie jest opłacona, miejsce od razu dla następnej osoby. Nigdy nie rzuca.
 */
export async function markOfferUndeliverable(waitlistId: string, reason: "bounced" | "failed"): Promise<void> {
  try {
    const result = await closeOffer(waitlistId, "missed", "undeliverable");
    if (result === "closed") console.log(`[offers] Oferta ${waitlistId} niedoręczona (${reason}) → missed.`);
  } catch (err) {
    console.error(`[offers] markOfferUndeliverable(${waitlistId}, ${reason}) nie powiódł się:`, err);
  }
}
