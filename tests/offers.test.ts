// Miejsce dla pierwszej osoby z kolejki (karta B) — CONTRACT.md §0b D25–D30, §2 „waitlist”, §3 „Przebieg kolejki”,
// „Zamknięcie oferty”, „Zegar”, Z56–Z58, Z63–Z65, Z69–Z72, Z75. Zapisy wstawiane wprost (bez karty A),
// sendOfferEmail zmockowany, Stripe zmockowany z prawdziwymi podpisami webhooka.
import { Collection, ObjectId } from "mongodb";
import Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { GET as cronRoute } from "@/app/api/cron/waitlist/route";
import { POST as webhookRoute } from "@/app/api/webhooks/stripe/route";
import { closeDb, getDb, WAITLIST_COLLECTION, WAITLIST_STATE_COLLECTION } from "@/lib/db";
import { EVENTS_COLLECTION } from "@/lib/events";
import { applyPoints, getFreshBalance } from "@/lib/loyalty";
import { retryOfferEmails, sendOfferEmail } from "@/lib/mail";
import { cancelOffer, markOfferUndeliverable, OFFER_GRACE_MS, processAllWaitlists, processWaitlist } from "@/lib/offers";
import { acceptPayment } from "@/lib/payments";
import { claimPointsSpend, createReservation, finishPointsSpend, saveCheckoutSession, WAITLIST_SEAT_TAKEN_MESSAGE } from "@/lib/reservations";
import { getStripe } from "@/lib/stripe";
import type { CreateReservationBody, Reservation, TrainEvent, WaitlistEntry, WaitlistState } from "@/lib/types";
import {
  apiCreate,
  apiGetReservation,
  paidSession,
  reservationsCollection,
  resetTestData,
  setTtl,
  WAITLIST_EVENT,
  WAITLIST_TEST_PRICE,
} from "./helpers";

vi.mock("@/lib/mail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mail")>();
  return { ...actual, sendOfferEmail: vi.fn(async () => {}), retryOfferEmails: vi.fn(async () => 0) };
});
vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return { ...actual, getStripe: vi.fn() };
});

const EVENT_ID = WAITLIST_EVENT._id;
const WEBHOOK_SECRET = "whsec_unit_only_not_real";
const CRON_SECRET = "c".repeat(40);
const realStripe = new Stripe("sk_test_unit_only_not_real");
const refundsCreate = vi.fn();

let consoleError: MockInstance<typeof console.error>;
let personSeq = 0;
let eventSeq = 0;

// --- pomocnicze ---

async function waitlistCollection(): Promise<Collection<WaitlistEntry>> {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

async function stateCollection(): Promise<Collection<WaitlistState>> {
  return (await getDb()).collection<WaitlistState>(WAITLIST_STATE_COLLECTION);
}

/** Osoba w kolejce (karta A robi to przez joinWaitlist; tu wprost, z rosnącym seq). */
async function addWaiting(eventId = EVENT_ID): Promise<WaitlistEntry> {
  personSeq++;
  const now = new Date();
  const state = await (await stateCollection()).findOneAndUpdate(
    { _id: eventId },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  const entry: WaitlistEntry = {
    _id: new ObjectId().toHexString().padEnd(32, "0"),
    eventId,
    customerName: `Osoba ${personSeq}`,
    email: `delivered+kolejka${personSeq}@resend.dev`,
    seq: state!.seq,
    status: "waiting",
    active: true,
    joinedAt: now,
    updatedAt: now,
  };
  await (await waitlistCollection()).insertOne(entry);
  return entry;
}

async function entry(id: string): Promise<WaitlistEntry | null> {
  return (await waitlistCollection()).findOne({ _id: id });
}

async function reservation(id: string | undefined): Promise<Reservation | null> {
  return id ? (await reservationsCollection()).findOne({ _id: new ObjectId(id) }) : null;
}

/** Pozycja jak w §2: 1 + liczba waiting z mniejszym seq. */
async function positionOf(e: WaitlistEntry): Promise<number> {
  return 1 + (await (await waitlistCollection()).countDocuments({ eventId: e.eventId, status: "waiting", seq: { $lt: e.seq } }));
}

/** Kurs testowy (wstawiany albo podmieniany). */
async function upsertEvent(event: TrainEvent): Promise<void> {
  const { _id, ...fields } = event;
  await (await getDb()).collection<TrainEvent>(EVENTS_COLLECTION).replaceOne({ _id }, fields, { upsert: true });
}

/** Zwykła rezerwacja miejsca (bez kolejki). */
async function occupy(seatId: string, email = `zajmuje-${seatId}@example.com`): Promise<string> {
  const result = await createReservation({ eventId: EVENT_ID, seatId, customerName: "Zajmujący Miejsce", email });
  if (!result.ok) throw new Error(`occupy ${seatId}: ${result.error}`);
  return result.reservationId;
}

/** expiresAt w bazie — zamiast czekać na TTL. */
async function expire(reservationId: string, msAgo: number): Promise<void> {
  await (await reservationsCollection()).updateOne(
    { _id: new ObjectId(reservationId) },
    { $set: { expiresAt: new Date(Date.now() - msAgo) } },
  );
}

/** Oba miejsca zajęte, potem n osób w kolejce. */
async function soldOutWith(n: number): Promise<{ seats: string[]; people: WaitlistEntry[] }> {
  const seats = [await occupy("1-1"), await occupy("1-2")];
  const people: WaitlistEntry[] = [];
  for (let i = 0; i < n; i++) people.push(await addWaiting());
  return { seats, people };
}

async function offerOf(person: WaitlistEntry): Promise<{ entry: WaitlistEntry; reservation: Reservation }> {
  const e = await entry(person._id);
  const r = await reservation(e?.reservationId);
  if (e?.status !== "offered" || !r) throw new Error(`brak oferty dla ${person._id}: ${e?.status}`);
  return { entry: e, reservation: r };
}

async function reservationsFor(waitlistId: string): Promise<number> {
  return (await reservationsCollection()).countDocuments({ waitlistId });
}

function stripeEvent(session: Stripe.Checkout.Session) {
  return {
    id: `evt_offers_${Date.now()}_${++eventSeq}`,
    object: "event",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: { object: session },
  };
}

async function postStripeEvent(event: ReturnType<typeof stripeEvent>): Promise<void> {
  const payload = JSON.stringify(event);
  const signature = realStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  const res = await webhookRoute(
    new Request("http://localhost:3000/api/webhooks/stripe", { method: "POST", body: payload, headers: { "stripe-signature": signature } }),
  );
  expect(res.status, await res.clone().text()).toBe(200);
}

async function apiCron(authorization?: string) {
  const res = await cronRoute(
    new Request("http://localhost:3000/api/cron/waitlist", { headers: authorization ? { authorization } : undefined }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  await resetTestData();
  setTtl(120);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
  vi.mocked(sendOfferEmail).mockReset().mockResolvedValue(undefined);
  vi.mocked(retryOfferEmails).mockReset().mockResolvedValue(0);
  refundsCreate.mockReset().mockImplementation(async (params: { payment_intent: string }) => ({ id: `re_${params.payment_intent}` }));
  vi.mocked(getStripe).mockReset().mockReturnValue({
    webhooks: realStripe.webhooks,
    refunds: { create: refundsCreate },
    checkout: { sessions: { retrieve: vi.fn().mockRejectedValue(new Error("bez synchronizacji w tych testach")) } },
  } as unknown as Stripe);
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  setTtl(undefined);
  await closeDb();
});

// --- Przebieg kolejki ---

describe("processWaitlist: oferty w kolejności zapisu (D25, D27, Z58)", () => {
  it("2 miejsca zwolnione 11 s temu, 3 osoby → oferty dla 1 i 2 na 1-1 i 1-2, osoba 3 czeka z pozycją 1", async () => {
    const { seats, people } = await soldOutWith(3);
    await expire(seats[0], 11_000);
    await expire(seats[1], 11_000);

    expect(await processWaitlist(EVENT_ID)).toEqual({ offered: 2, missed: 0, done: 0, skipped: false });

    const first = await offerOf(people[0]);
    const second = await offerOf(people[1]);
    expect(first.entry.seatId).toBe("1-1");
    expect(second.entry.seatId).toBe("1-2");
    for (const [offer, person] of [[first, people[0]], [second, people[1]]] as const) {
      expect(offer.reservation).toMatchObject({
        status: "held",
        active: true,
        waitlistId: person._id,
        email: person.email,
        customerName: person.customerName,
        amount: WAITLIST_TEST_PRICE,
      });
      expect(offer.entry.offerExpiresAt).toEqual(offer.reservation.expiresAt);
      expect(offer.reservation.expiresAt.getTime() - offer.reservation.createdAt.getTime()).toBe(120_000);
    }
    const third = (await entry(people[2]._id))!;
    expect(third).toMatchObject({ status: "waiting", active: true });
    expect(await positionOf(third)).toBe(1);
    expect(vi.mocked(sendOfferEmail).mock.calls.map(([id]) => id)).toEqual([people[0]._id, people[1]._id]);
  });

  it("D27: rezerwacja wygasła 5 s temu (okno płatności) → jeszcze bez oferty", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 5_000);
    expect(await processWaitlist(EVENT_ID)).toMatchObject({ offered: 0, skipped: false });
    expect(await entry(people[0]._id)).toMatchObject({ status: "waiting" });
    expect(OFFER_GRACE_MS).toBe(10_000);
  });

  it("oferta nie dłużej niż do odjazdu (Z72)", async () => {
    const soonId = "test-waitlist-soon";
    const startsAt = new Date(Date.now() + 30_000).toISOString();
    await upsertEvent({ ...WAITLIST_EVENT, _id: soonId, startsAt });
    const person = await addWaiting(soonId);
    await processWaitlist(soonId);
    const { reservation: offered } = await offerOf(person);
    expect(offered.expiresAt.toISOString()).toBe(startsAt);
  });

  it("kurs bez kolejki → jedno zapytanie, bez blokady", async () => {
    expect(await processWaitlist(EVENT_ID)).toEqual({ offered: 0, missed: 0, done: 0, skipped: false });
    expect(await (await stateCollection()).findOne({ _id: EVENT_ID })).toBeNull();
  });
});

describe("Z57, Z58: równoległe przebiegi", () => {
  it("10× processWaitlist + processAllWaitlists naraz → jedna rezerwacja na miejsce i na zapis, oferty dla 1 i 2, nie 3", async () => {
    const { seats, people } = await soldOutWith(3);
    await expire(seats[0], 11_000);
    await expire(seats[1], 11_000);

    const results = await Promise.all([
      ...Array.from({ length: 10 }, () => processWaitlist(EVENT_ID)),
      processAllWaitlists(),
      processAllWaitlists(),
    ]);
    const offered = results.reduce((sum, r) => sum + r.offered, 0);
    expect(offered).toBe(2);

    const active = await (await reservationsCollection()).find({ eventId: EVENT_ID, active: true }).toArray();
    expect(active.map((r) => r.seatId).sort()).toEqual(["1-1", "1-2"]);
    expect(active.every((r) => typeof r.waitlistId === "string")).toBe(true);
    for (const person of people) expect(await reservationsFor(person._id)).toBe(person === people[2] ? 0 : 1);
    expect((await entry(people[0]._id))?.status).toBe("offered");
    expect((await entry(people[1]._id))?.status).toBe("offered");
    expect((await entry(people[2]._id))?.status).toBe("waiting");
    expect(vi.mocked(sendOfferEmail)).toHaveBeenCalledTimes(2);
    // Każda blokada zwolniona.
    expect((await (await stateCollection()).findOne({ _id: EVENT_ID }))?.lockUntil).toBeUndefined();
  });
});

// --- Zwykła rezerwacja a kolejka (D28) ---

describe("D28, Z56: POST /api/reservations, gdy ktoś czeka", () => {
  it("wolne miejsce, na które czeka kolejka (jeszcze w oknie D27) → 409 SEAT_TAKEN z komunikatem kolejki", async () => {
    const { seats } = await soldOutWith(1);
    await expire(seats[0], 5_000);
    const res = await apiCreate({ eventId: EVENT_ID, seatId: "1-1", customerName: "Ktoś Z Zewnątrz", email: "obcy@example.com" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "SEAT_TAKEN", message: WAITLIST_SEAT_TAKEN_MESSAGE });
  });

  it("przesunięta kolejka zabiera miejsce osobie z kolejki, a obcy dostaje 409", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    const res = await apiCreate({ eventId: EVENT_ID, seatId: "1-1", customerName: "Ktoś Z Zewnątrz", email: "obcy@example.com" });
    expect(res.status).toBe(409);
    expect((await entry(people[0]._id))?.status).toBe("offered");
  });

  it("bez kolejki → 201 jak dotąd", async () => {
    const res = await apiCreate({ eventId: EVENT_ID, seatId: "1-1", customerName: "Anna", email: "anna@example.com" });
    expect(res.status).toBe(201);
  });

  it("właściciel oferty powtarza swoją rezerwację → 200 z tą samą rezerwacją (D6), choć ktoś dalej czeka", async () => {
    const { seats, people } = await soldOutWith(2);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    const body: CreateReservationBody = { eventId: EVENT_ID, seatId: "1-1", customerName: people[0].customerName, email: people[0].email };
    const res = await apiCreate(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reservationId: offered._id.toHexString() });
  });

  it("oferta powstaje w trakcie POST-a dla tej samej osoby → 200 z ofertą, nie 409", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    const res = await apiCreate({ eventId: EVENT_ID, seatId: "1-1", customerName: people[0].customerName, email: people[0].email });
    expect(res.status).toBe(200);
    expect((await entry(people[0]._id))?.reservationId).toBe((res.body as { reservationId: string }).reservationId);
  });
});

// --- Koniec oferty ---

describe("oferta opłacona albo wygasła (Z64)", () => {
  it("opłacona → done; wygasła → missed (expired) i oferta dla następnej osoby", async () => {
    const { seats, people } = await soldOutWith(3);
    await expire(seats[0], 11_000);
    await expire(seats[1], 11_000);
    await processWaitlist(EVENT_ID);
    const paid = await offerOf(people[0]);
    const lapsed = await offerOf(people[1]);

    expect(await acceptPayment(paidSession(paid.reservation._id.toHexString(), { amount_total: WAITLIST_TEST_PRICE }), Date.now())).toBeTruthy();
    await expire(lapsed.reservation._id.toHexString(), 11_000);

    expect(await processWaitlist(EVENT_ID)).toMatchObject({ done: 1, missed: 1, offered: 1 });
    expect(await entry(people[0]._id)).toMatchObject({ status: "done", active: false });
    expect(await entry(people[1]._id)).toMatchObject({ status: "missed", missedReason: "expired", active: false });
    const next = await offerOf(people[2]);
    expect(next.entry.seatId).toBe("1-2");
    expect(await reservation(lapsed.reservation._id.toHexString())).toMatchObject({ status: "expired", active: false });
  });

  it("GET rezerwacji oferty → fromWaitlist: true; zwykłej → false", async () => {
    const { seats, people } = await soldOutWith(1);
    expect((await apiGetReservation(seats[1])).body).toMatchObject({ fromWaitlist: false });
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    expect((await apiGetReservation(offered._id.toHexString())).body).toMatchObject({ fromWaitlist: true, status: "held" });
  });
});

describe("markOfferUndeliverable (D29, Z65)", () => {
  it("→ missed (undeliverable), rezerwacja zamknięta, następna osoba ma ofertę; drugi raz nic nie zmienia", async () => {
    const { seats, people } = await soldOutWith(2);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const first = await offerOf(people[0]);

    await markOfferUndeliverable(people[0]._id, "bounced");
    expect(await entry(people[0]._id)).toMatchObject({ status: "missed", missedReason: "undeliverable", active: false });
    expect(await reservation(first.reservation._id.toHexString())).toMatchObject({ status: "expired", active: false });
    const second = await offerOf(people[1]);
    expect(second.entry.seatId).toBe("1-1");

    await markOfferUndeliverable(people[0]._id, "bounced");
    expect(await offerOf(people[1])).toEqual(second);
  });

  it("mail odbity już w trakcie wysyłki (z przebiegu) → miejsce od razu dla następnej osoby, bez czekania na blokadę", async () => {
    const { seats, people } = await soldOutWith(2);
    await expire(seats[0], 11_000);
    vi.mocked(sendOfferEmail).mockImplementationOnce(async (id) => markOfferUndeliverable(id, "failed"));
    await processWaitlist(EVENT_ID);
    expect(await entry(people[0]._id)).toMatchObject({ status: "missed", missedReason: "undeliverable" });
    expect((await offerOf(people[1])).entry.seatId).toBe("1-1");
  });

  it("opłacona oferta → done, bilet zostaje", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    await acceptPayment(paidSession(offered._id.toHexString(), { amount_total: WAITLIST_TEST_PRICE }), Date.now());

    await markOfferUndeliverable(people[0]._id, "bounced");
    expect(await entry(people[0]._id)).toMatchObject({ status: "done" });
    expect(await reservation(offered._id.toHexString())).toMatchObject({ status: "paid", active: true });
  });
});

describe("cancelOffer (D30, Z63)", () => {
  it("nieopłacona → left i oferta dla następnej osoby w tym samym wywołaniu", async () => {
    const { seats, people } = await soldOutWith(2);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const first = await offerOf(people[0]);

    expect(await cancelOffer(people[0]._id)).toBe("left");
    expect(await entry(people[0]._id)).toMatchObject({ status: "left", active: false });
    expect(await reservation(first.reservation._id.toHexString())).toMatchObject({ status: "expired", active: false });
    expect((await offerOf(people[1])).entry.seatId).toBe("1-1");
  });

  it("opłacona → done, bilet zostaje", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    const code = await acceptPayment(paidSession(offered._id.toHexString(), { amount_total: WAITLIST_TEST_PRICE }), Date.now());

    expect(await cancelOffer(people[0]._id)).toBe("done");
    expect(await entry(people[0]._id)).toMatchObject({ status: "done" });
    expect(await reservation(offered._id.toHexString())).toMatchObject({ status: "paid", code });
  });

  it("zapis nie offered (waiting, left, zły id) → not_offered", async () => {
    const person = await addWaiting();
    expect(await cancelOffer(person._id)).toBe("not_offered");
    expect(await cancelOffer("nie-id")).toBe("not_offered");
    expect(await cancelOffer("f".repeat(32))).toBe("not_offered");
  });

  it("5 równoległych cancelOffer + processWaitlist → jedna następna oferta", async () => {
    const { seats, people } = await soldOutWith(3);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    vi.mocked(sendOfferEmail).mockClear();

    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => cancelOffer(people[0]._id)),
      processWaitlist(EVENT_ID),
      processWaitlist(EVENT_ID),
    ]);
    expect(results.slice(0, 5).filter((r) => r === "left")).toHaveLength(1);
    // Następna oferta powstaje w tym samym albo kolejnym przebiegu — dokładnie jedna.
    await processWaitlist(EVENT_ID);
    expect((await entry(people[1]._id))?.status).toBe("offered");
    expect((await entry(people[2]._id))?.status).toBe("waiting");
    expect(await (await reservationsCollection()).countDocuments({ eventId: EVENT_ID, seatId: "1-1", active: true })).toBe(1);
    expect(vi.mocked(sendOfferEmail)).toHaveBeenCalledTimes(1);
  });

  it("Z71: oferta z pobranymi punktami zamknięta → punkty wracają raz", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    const id = offered._id.toHexString();
    expect(await getFreshBalance(people[0].email)).toBe(1000);
    await claimPointsSpend(id, 1000);
    expect(await applyPoints(people[0].email, -1000, `spend-${id}`, { waitForApproval: true })).toBe("done");
    await finishPointsSpend(id, "done");
    expect(await getFreshBalance(people[0].email)).toBe(0);

    expect(await cancelOffer(people[0]._id)).toBe("left");
    expect(await cancelOffer(people[0]._id)).toBe("not_offered");
    expect(await getFreshBalance(people[0].email)).toBe(1000);
    expect(await reservation(id)).toMatchObject({ status: "expired", loyalty: { refund: { status: "done", points: 1000 } } });
  });

  it("Z63: płatność ze starej strony Stripe po wypisaniu → zwrot pieniędzy i punktów, brak biletu", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    const id = offered._id.toHexString();
    await claimPointsSpend(id, 1000);
    await applyPoints(people[0].email, -1000, `spend-${id}`, { waitForApproval: true });
    await finishPointsSpend(id, "done");
    await saveCheckoutSession(id, { sessionId: `cs_test_${id}`, url: "https://checkout.stripe.com/x", pointsUsed: 1000, cardAmount: WAITLIST_TEST_PRICE - 1000 });

    expect(await cancelOffer(people[0]._id)).toBe("left");
    await postStripeEvent(stripeEvent(paidSession(id, { amount_total: WAITLIST_TEST_PRICE - 1000 })));

    expect(refundsCreate).toHaveBeenCalledTimes(1);
    expect(await reservation(id)).toMatchObject({ status: "expired", active: false, code: null });
    expect(await getFreshBalance(people[0].email)).toBe(1000);
  });
});

// --- Odporność ---

describe("Z70: przerwany przebieg", () => {
  it("rezerwacja z waitlistId jest, zapis dalej waiting → offered bez drugiej rezerwacji", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    // Funkcja padła po wstawieniu rezerwacji, przed przejściem zapisu.
    await (await reservationsCollection()).updateOne({ _id: new ObjectId(seats[0]) }, { $set: { status: "expired", active: false } });
    const orphan = new ObjectId();
    await (await reservationsCollection()).insertOne({
      _id: orphan,
      eventId: EVENT_ID,
      seatId: "1-1",
      customerName: people[0].customerName,
      email: people[0].email,
      amount: WAITLIST_TEST_PRICE,
      code: null,
      status: "held",
      active: true,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      waitlistId: people[0]._id,
    });

    expect(await processWaitlist(EVENT_ID)).toMatchObject({ offered: 1 });
    expect(await entry(people[0]._id)).toMatchObject({ status: "offered", reservationId: orphan.toHexString(), seatId: "1-1" });
    expect(await reservationsFor(people[0]._id)).toBe(1);
    expect(await reservation(orphan.toHexString())).toMatchObject({ status: "held", active: true });
  });

  it("martwa rezerwacja dawno przerwanego przebiegu → osoba dostaje nową, ważną ofertę", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    const dead = new ObjectId();
    await (await reservationsCollection()).insertOne({
      _id: dead,
      eventId: EVENT_ID,
      seatId: "1-1",
      customerName: people[0].customerName,
      email: people[0].email,
      amount: WAITLIST_TEST_PRICE,
      code: null,
      status: "expired",
      active: false,
      createdAt: new Date(Date.now() - 3_600_000),
      expiresAt: new Date(Date.now() - 3_000_000),
      waitlistId: people[0]._id,
    });

    await processWaitlist(EVENT_ID);
    const { reservation: offered } = await offerOf(people[0]);
    expect(offered._id.equals(dead)).toBe(false);
    expect(offered.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await reservationsFor(people[0]._id)).toBe(1);
  });
});

describe("blokada kursu (D26)", () => {
  it("świeża blokada → skipped, nic się nie zmienia", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    const until = new Date(Date.now() + 10_000);
    await (await stateCollection()).updateOne({ _id: EVENT_ID }, { $set: { lockUntil: until } });

    expect(await processWaitlist(EVENT_ID)).toMatchObject({ skipped: true, offered: 0 });
    expect(await entry(people[0]._id)).toMatchObject({ status: "waiting" });
    expect((await (await stateCollection()).findOne({ _id: EVENT_ID }))?.lockUntil).toEqual(until);
  });

  it("blokada starsza niż 15 s (funkcja padła) → przejęta, kolejka rusza, blokada zwolniona", async () => {
    const { seats, people } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    await (await stateCollection()).updateOne({ _id: EVENT_ID }, { $set: { lockUntil: new Date(Date.now() - 1_000) } });

    expect(await processWaitlist(EVENT_ID)).toMatchObject({ skipped: false, offered: 1 });
    expect((await entry(people[0]._id))?.status).toBe("offered");
    expect((await (await stateCollection()).findOne({ _id: EVENT_ID }))?.lockUntil).toBeUndefined();
  });
});

describe("Z72: kurs odjechał", () => {
  it("waiting → missed (departed); trwająca oferta domknięta, kurs znika z zegara", async () => {
    const departedId = "test-waitlist-departed";
    await upsertEvent({ ...WAITLIST_EVENT, _id: departedId, startsAt: new Date(Date.now() - 60_000).toISOString() });
    const waiting = await addWaiting(departedId);
    const offered = await addWaiting(departedId);
    await (await waitlistCollection()).updateOne(
      { _id: offered._id },
      { $set: { status: "offered", reservationId: new ObjectId().toHexString(), seatId: "1-1", offerExpiresAt: new Date(Date.now() - 60_000) } },
    );

    expect(await processWaitlist(departedId)).toMatchObject({ missed: 2, skipped: false });
    expect(await entry(waiting._id)).toMatchObject({ status: "missed", missedReason: "departed", active: false });
    expect(await entry(offered._id)).toMatchObject({ status: "missed", missedReason: "expired", active: false });
    expect(await processAllWaitlists()).toMatchObject({ events: 0 });
  });
});

describe("Z75: awaria w środku przebiegu", () => {
  it("błąd bazy → skipped: true, bez wyjątku, blokada zwolniona, błąd w logu", async () => {
    const { seats } = await soldOutWith(1);
    await expire(seats[0], 11_000);
    vi.spyOn(Collection.prototype, "distinct").mockRejectedValueOnce(new Error("Mongo padło"));

    await expect(processWaitlist(EVENT_ID)).resolves.toMatchObject({ skipped: true });
    expect((await (await stateCollection()).findOne({ _id: EVENT_ID }))?.lockUntil).toBeUndefined();
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("processWaitlist"), expect.any(Error));
  });

  it("błąd kolejki nie psuje zwykłej rezerwacji — POST dalej odpowiada (409 albo 201), nie 500", async () => {
    await addWaiting();
    vi.spyOn(Collection.prototype, "distinct").mockRejectedValue(new Error("Mongo padło"));
    const res = await apiCreate({ eventId: EVENT_ID, seatId: "1-1", customerName: "Anna", email: "anna@example.com" });
    expect([201, 409]).toContain(res.status);
  });
});

// --- Zegar ---

describe("GET /api/cron/waitlist (Z69)", () => {
  it.each([
    ["brak sekretu w env", "", `Bearer ${CRON_SECRET}`],
    ["zły sekret", CRON_SECRET, `Bearer ${"x".repeat(40)}`],
    ["brak nagłówka", CRON_SECRET, undefined],
  ])("%s → 401", async (_name, secret, authorization) => {
    vi.stubEnv("CRON_SECRET", secret);
    const res = await apiCron(authorization);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "UNAUTHORIZED", message: expect.any(String) });
  });

  it("poprawny sekret → 200 z licznikami; bez kolejek nic nie robi", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    expect((await apiCron(`Bearer ${CRON_SECRET}`)).body).toEqual({ events: 0, offered: 0, missed: 0, emails: 0 });

    const { seats, people } = await soldOutWith(2);
    await expire(seats[0], 11_000);
    vi.mocked(retryOfferEmails).mockResolvedValueOnce(1);
    const res = await apiCron(`Bearer ${CRON_SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ events: 1, offered: 1, missed: 0, emails: 1 });
    expect((await entry(people[0]._id))?.status).toBe("offered");
  });
});
