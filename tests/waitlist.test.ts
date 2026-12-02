// [E4] Karta A — lista oczekujących: zapis, pozycja, odczyt, wypisanie, soldOut, limit ruchu.
// CONTRACT.md §3 „Lista oczekujących — szczegóły”, D23, D24, D28, D30, D33, Z56, Z58–Z63.
// processWaitlist (karta B) jest opakowany w vi.fn: domyślnie prawdziwy, a w testach samej karty A
// podmieniany na „nic nie rób”, żeby kolejka nie ruszała się pod spodem.
import { ObjectId } from "mongodb";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as joinRoute } from "@/app/api/events/[id]/waitlist/route";
import { DELETE as leaveRoute, GET as statusRoute } from "@/app/api/waitlist/[id]/route";
import { closeDb, getDb, WAITLIST_COLLECTION, WAITLIST_STATE_COLLECTION } from "@/lib/db";
import { processWaitlist } from "@/lib/offers";
import { acceptPayment } from "@/lib/payments";
import { RATE_LIMITS_COLLECTION } from "@/lib/rateLimit";
import { WAITLIST_SEAT_TAKEN_MESSAGE } from "@/lib/reservations";
import type { Reservation, WaitlistEntry, WaitlistResponse } from "@/lib/types";
import { WAITLIST_MAX_ACTIVE } from "@/lib/waitlist";
import {
  apiCreate,
  apiGetEvent,
  DEPARTED_EVENT,
  FUTURE_EVENT,
  paidSession,
  reservationsCollection,
  resetTestData,
  setTtl,
  validBody,
  WAITLIST_EVENT,
  WAITLIST_TEST_PRICE,
  type ApiResult,
} from "./helpers";

vi.mock("@/lib/offers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/offers")>();
  return { ...actual, processWaitlist: vi.fn(actual.processWaitlist) };
});

const realOffers = await vi.importActual<typeof import("@/lib/offers")>("@/lib/offers");
const processMock = vi.mocked(processWaitlist);

/** Karta A osobno: kolejka się nie rusza (nikt nie dostaje ofert). */
function freezeQueue(): void {
  processMock.mockResolvedValue({ offered: 0, missed: 0, done: 0, skipped: false });
}

const BASE = "http://localhost:3000";
const EVENT_ID = WAITLIST_EVENT._id;

async function toResult(res: Response): Promise<ApiResult> {
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, body, text, headers: res.headers };
}

/** POST /api/events/:id/waitlist. Obiekt → JSON; string → wysłany dosłownie. */
async function join(body: unknown, eventId = EVENT_ID, headers: HeadersInit = {}): Promise<ApiResult> {
  const req = new Request(`${BASE}/api/events/x/waitlist`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });
  return toResult(await joinRoute(req, { params: Promise.resolve({ id: eventId }) }));
}

function person(email: string, customerName = "Ola Kolejkowa") {
  return { email, customerName };
}

async function status(id: string, headers: HeadersInit = {}): Promise<ApiResult> {
  const req = new Request(`${BASE}/api/waitlist/x`, { headers });
  return toResult(await statusRoute(req, { params: Promise.resolve({ id }) }));
}

async function leave(id: string): Promise<ApiResult> {
  const req = new Request(`${BASE}/api/waitlist/x`, { method: "DELETE" });
  return toResult(await leaveRoute(req, { params: Promise.resolve({ id }) }));
}

function idOf(res: ApiResult): string {
  return (res.body as { waitlistId: string }).waitlistId;
}

async function waitlistCollection() {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

/** Rezerwacja miejsca kursu z kolejką zwykłą ścieżką API. Zwraca reservationId. */
async function reserveSeat(seatId: string): Promise<string> {
  const res = await apiCreate(validBody({ eventId: EVENT_ID, seatId }));
  expect(res.status).toBe(201);
  return (res.body as { reservationId: string }).reservationId;
}

/** Oba miejsca waitlist-test zajęte → kurs wyprzedany. */
async function sellOut(): Promise<{ first: string; second: string }> {
  return { first: await reserveSeat("1-1"), second: await reserveSeat("1-2") };
}

/** Rezerwacja wygasła ponad 10 s temu (D27) — bez czekania na TTL. */
async function expireReservation(reservationId: string): Promise<void> {
  await (await reservationsCollection()).updateOne(
    { _id: new ObjectId(reservationId) },
    { $set: { expiresAt: new Date(Date.now() - 11_000) } },
  );
}

async function findReservation(reservationId: string): Promise<Reservation | null> {
  return (await reservationsCollection()).findOne({ _id: new ObjectId(reservationId) });
}

beforeEach(async () => {
  processMock.mockReset();
  processMock.mockImplementation(realOffers.processWaitlist);
  setTtl(60);
  await resetTestData();
  await (await getDb()).collection(RATE_LIMITS_COLLECTION).deleteMany({});
});
afterAll(async () => {
  setTtl(undefined);
  await closeDb();
});

describe("POST /api/events/:id/waitlist — walidacja (§3 krok 2)", () => {
  const long = (n: number) => "x".repeat(n);
  it.each([
    ["brak pól", {}],
    ["brak imienia", { email: "jan@example.com" }],
    ["brak e-maila", { customerName: "Jan" }],
    ["e-mail jako liczba", { email: 123, customerName: "Jan" }],
    ["imię jako liczba", { email: "jan@example.com", customerName: 5 }],
    ["operator Mongo zamiast e-maila", { email: { $ne: null }, customerName: "Jan" }],
    ["puste imię po trim", { email: "jan@example.com", customerName: "   " }],
    ["za długie imię", { email: "jan@example.com", customerName: long(101) }],
    ["za długi e-mail", { email: `${long(250)}@example.com`, customerName: "Jan" }],
    ["zły e-mail", { email: "to-nie-mail", customerName: "Jan" }],
    ["znak sterujący w imieniu", { email: "jan@example.com", customerName: "Jan\nKowalski" }],
    ["tablica", [person("jan@example.com")]],
    ["null", null],
  ])("%s → 400 VALIDATION_ERROR", async (_label, body) => {
    const res = await join(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "VALIDATION_ERROR" });
    expect(typeof (res.body as { message: string }).message).toBe("string");
  });

  it("nie-JSON → 400", async () => {
    const res = await join("email=jan@example.com&customerName=Jan");
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "VALIDATION_ERROR" });
  });

  it("body > 10 kB → 400", async () => {
    const res = await join(JSON.stringify({ ...person("jan@example.com"), padding: "x".repeat(11 * 1024) }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "VALIDATION_ERROR" });
  });

  it("te same komunikaty co rezerwacja (wspólna walidacja)", async () => {
    const waitlist = await join({ email: "zły", customerName: "Jan" });
    const reservation = await apiCreate({ eventId: EVENT_ID, seatId: "1-1", email: "zły", customerName: "Jan" });
    expect((waitlist.body as { message: string }).message).toBe((reservation.body as { message: string }).message);
  });

  it("nieistniejący kurs → 404 EVENT_NOT_FOUND", async () => {
    for (const id of ["nie-ma-takiego", '{"$ne":null}', "x".repeat(300)]) {
      const res = await join(person("jan@example.com"), id);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "EVENT_NOT_FOUND" });
    }
  });

  it("kurs z wolnym miejscem → 409 EVENT_NOT_SOLD_OUT (Z59)", async () => {
    const res = await join(person("jan@example.com"), FUTURE_EVENT._id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "EVENT_NOT_SOLD_OUT" });
    await reserveSeat("1-1");
    expect((await join(person("jan@example.com"))).body).toMatchObject({ error: "EVENT_NOT_SOLD_OUT" });
    expect(await (await waitlistCollection()).countDocuments({})).toBe(0);
  });

  it("odjechany kurs → 409 EVENT_DEPARTED (Z59)", async () => {
    const res = await join(person("jan@example.com"), DEPARTED_EVENT._id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "EVENT_DEPARTED" });
  });
});

describe("zapis i pozycja (D23, Z58, Z60)", () => {
  beforeEach(sellOut);

  it("pierwszy zapis → 201 pozycja 1, drugi e-mail → 2; id to 32 znaki hex (D33)", async () => {
    const first = await join(person("delivered+w1@resend.dev"));
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ waitlistId: expect.stringMatching(/^[0-9a-f]{32}$/), position: 1 });
    expect(first.headers.get("cache-control")).toBe("no-store");
    const second = await join(person("delivered+w2@resend.dev"));
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ position: 2 });
    expect(idOf(second)).not.toBe(idOf(first));
  });

  it("ten sam e-mail wielkimi literami i ze spacjami → 200 i ten sam waitlistId (Z60)", async () => {
    const first = await join(person("jan@example.com", "Jan"));
    await join(person("ola@example.com"));
    const again = await join(person("  JAN@Example.COM ", "Inne Imię"));
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ waitlistId: idOf(first), position: 1 });
    expect(await (await waitlistCollection()).countDocuments({ email: "jan@example.com" })).toBe(1);
  });

  it("10 równoległych zapisów tego samego e-maila → jeden zapis, wszyscy ten sam waitlistId", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => join(person(i % 2 ? "Rownolegla@Example.com" : "rownolegla@example.com"))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(results.map(idOf)).size).toBe(1);
    expect(results.every((r) => (r.body as { position: number }).position === 1)).toBe(true);
    expect(await (await waitlistCollection()).countDocuments({})).toBe(1);
  });

  it("10 różnych e-maili równolegle → pozycje 1..10 bez powtórzeń, zgodne z seq (Z58)", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => join(person(`osoba${i}@example.com`))));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const positions = results.map((r) => (r.body as { position: number }).position);
    expect([...positions].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // Pozycja z odpowiedzi to pozycja z bazy: kolejność seq.
    const entries = await (await waitlistCollection()).find({}).sort({ seq: 1 }).toArray();
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const [index, entry] of entries.entries()) {
      const res = results.find((r) => idOf(r) === entry._id)!;
      expect((res.body as { position: number }).position).toBe(index + 1);
    }
  });

  it(`${WAITLIST_MAX_ACTIVE} aktywnych → 409 WAITLIST_FULL; zapisany e-mail dalej dostaje 200 (Z61)`, async () => {
    const now = new Date();
    const entries: WaitlistEntry[] = Array.from({ length: WAITLIST_MAX_ACTIVE }, (_, i) => ({
      _id: (i + 1).toString(16).padStart(32, "0"),
      eventId: EVENT_ID,
      customerName: `Osoba ${i}`,
      email: `pelna${i}@example.com`,
      seq: i + 1,
      status: "waiting",
      active: true,
      joinedAt: now,
      updatedAt: now,
    }));
    await (await waitlistCollection()).insertMany(entries);
    await (await getDb())
      .collection<{ _id: string; seq: number }>(WAITLIST_STATE_COLLECTION)
      .updateOne({ _id: EVENT_ID }, { $set: { seq: WAITLIST_MAX_ACTIVE } }, { upsert: true });

    const full = await join(person("za-pozno@example.com"));
    expect(full.status).toBe(409);
    expect(full.body).toMatchObject({ error: "WAITLIST_FULL" });
    const already = await join(person("pelna7@example.com"));
    expect(already.status).toBe(200);
    expect(already.body).toEqual({ waitlistId: entries[7]._id, position: 8 });

    // Wypisani nie liczą się do limitu.
    await (await waitlistCollection()).updateOne({ _id: entries[0]._id }, { $set: { status: "left", active: false } });
    expect((await join(person("za-pozno@example.com"))).status).toBe(201);
  });

  it("po wypisaniu ponowny zapis dostaje nowy waitlistId i trafia na koniec kolejki", async () => {
    const first = await join(person("wraca@example.com"));
    await join(person("druga@example.com"));
    expect((await leave(idOf(first))).status).toBe(200);
    const back = await join(person("wraca@example.com"));
    expect(back.status).toBe(201);
    expect(idOf(back)).not.toBe(idOf(first));
    expect(back.body).toMatchObject({ position: 2 });
  });
});

describe("GET /api/waitlist/:id (Z62)", () => {
  it.each([
    ["abc", "abc"],
    ["ObjectId", new ObjectId().toHexString()],
    ["33 znaki", "a".repeat(33)],
    ["wielkie litery", "A".repeat(32)],
    ['{"$ne":null}', '{"$ne":null}'],
    ["%7B%7D", "%7B%7D"],
    ["300 znaków", "f".repeat(300)],
    ["poprawny format, brak zapisu", "0".repeat(32)],
  ])("%s → 404 WAITLIST_NOT_FOUND", async (_label, id) => {
    for (const res of [await status(id), await leave(id)]) {
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "WAITLIST_NOT_FOUND" });
    }
  });

  it("jawna lista pól — bez e-maila i imienia", async () => {
    await sellOut();
    const joined = await join(person("tajny@example.com", "Tajne Nazwisko"));
    const res = await status(idOf(joined));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ waitlistId: idOf(joined), eventId: EVENT_ID, status: "waiting", position: 1 });
    expect(res.text).not.toContain("tajny@example.com");
    expect(res.text).not.toContain("Tajne Nazwisko");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("po wypisaniu osoby 1 osoba 2 ma pozycję 1, osoba 3 — 2", async () => {
    await sellOut();
    const [a, b, c] = [
      await join(person("a@example.com")),
      await join(person("b@example.com")),
      await join(person("c@example.com")),
    ];
    await leave(idOf(a));
    expect((await status(idOf(b))).body).toMatchObject({ status: "waiting", position: 1 });
    expect((await status(idOf(c))).body).toMatchObject({ status: "waiting", position: 2 });
    expect((await status(idOf(a))).body).toMatchObject({ status: "left", position: null });
  });

  it("odczyt przesuwa kolejkę: wygasłe miejsce → oferta z reservationId i offerExpiresAt", async () => {
    const { first } = await sellOut();
    const joined = await join(person("delivered+oferta@resend.dev"));
    await expireReservation(first);
    const res = await status(idOf(joined));
    const body = res.body as WaitlistResponse;
    expect(body).toMatchObject({ status: "offered", position: null });
    expect(body.reservationId).toMatch(/^[0-9a-f]{24}$/);
    expect(new Date(body.offerExpiresAt!).toISOString()).toBe(body.offerExpiresAt);
    expect(Object.keys(body).sort()).toEqual(
      ["eventId", "offerExpiresAt", "position", "reservationId", "status", "waitlistId"].sort(),
    );
  });
});

describe("DELETE /api/waitlist/:id (D30, Z63)", () => {
  beforeEach(sellOut);

  it("waiting → left; drugi raz → 200 left bez zmian", async () => {
    const joined = await join(person("wypis@example.com"));
    const first = await leave(idOf(joined));
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ waitlistId: idOf(joined), eventId: EVENT_ID, status: "left", position: null });
    const entry = await (await waitlistCollection()).findOne({ _id: idOf(joined) });
    expect(entry).toMatchObject({ status: "left", active: false });
    const second = await leave(idOf(joined));
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ status: "left" });
  });

  it("done → 409 ALREADY_PAID; missed → 200 bez zmian", async () => {
    const done = await join(person("kupil@example.com"));
    const missed = await join(person("nie-zdazyl@example.com"));
    const waitlist = await waitlistCollection();
    await waitlist.updateOne({ _id: idOf(done) }, { $set: { status: "done", active: false } });
    await waitlist.updateOne({ _id: idOf(missed) }, { $set: { status: "missed", active: false, missedReason: "expired" } });

    const paid = await leave(idOf(done));
    expect(paid.status).toBe(409);
    expect(paid.body).toMatchObject({ error: "ALREADY_PAID" });
    const lapsed = await leave(idOf(missed));
    expect(lapsed.status).toBe(200);
    expect(lapsed.body).toMatchObject({ status: "missed" });
  });

  it("offered → cancelOffer: left, rezerwacja oferty zamknięta, miejsce dostaje następna osoba", async () => {
    const reservations = await reservationsCollection();
    const [w1, w2] = [await join(person("delivered+w1@resend.dev")), await join(person("delivered+w2@resend.dev"))];
    const seat = await reservations.findOne({ eventId: EVENT_ID, seatId: "1-1", active: true });
    await expireReservation(seat!._id.toHexString());

    const offer = (await status(idOf(w1))).body as WaitlistResponse;
    expect(offer.status).toBe("offered");

    const left = await leave(idOf(w1));
    expect(left.status).toBe(200);
    expect(left.body).toMatchObject({ status: "left", position: null });
    expect(await findReservation(offer.reservationId!)).toMatchObject({ status: "expired", active: false });

    const next = (await status(idOf(w2))).body as WaitlistResponse;
    expect(next).toMatchObject({ status: "offered" });
    expect(next.reservationId).not.toBe(offer.reservationId);
  });

  it("offered, ale rezerwacja zdążyła się opłacić → 409 ALREADY_PAID, bilet zostaje", async () => {
    const reservations = await reservationsCollection();
    const w1 = await join(person("delivered+placi@resend.dev"));
    const seat = await reservations.findOne({ eventId: EVENT_ID, seatId: "1-2", active: true });
    await expireReservation(seat!._id.toHexString());
    const offer = (await status(idOf(w1))).body as WaitlistResponse;
    expect(await acceptPayment(paidSession(offer.reservationId!, { amount_total: WAITLIST_TEST_PRICE }), Date.now())).toBeTruthy();

    const res = await leave(idOf(w1));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "ALREADY_PAID" });
    expect(await findReservation(offer.reservationId!)).toMatchObject({ status: "paid", active: true });
    expect((await status(idOf(w1))).body).toMatchObject({ status: "done" });
  });

  it("wypisanie w wyścigu z ofertą nie gubi wypisania (Z63)", async () => {
    const reservations = await reservationsCollection();
    for (let round = 0; round < 5; round++) {
      await resetTestData();
      await sellOut();
      const w1 = await join(person(`delivered+wyscig${round}@resend.dev`));
      const seat = await reservations.findOne({ eventId: EVENT_ID, seatId: "1-1", active: true });
      await expireReservation(seat!._id.toHexString());

      const [res] = await Promise.all([leave(idOf(w1)), realOffers.processWaitlist(EVENT_ID)]);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "left" });
      // Żadna rezerwacja tego zapisu nie trzyma miejsca.
      const held = await reservations.countDocuments({ waitlistId: idOf(w1), active: true });
      expect(held).toBe(0);
    }
  });

  it("dwie osoby wypisują się naraz → obie left, kolejność reszty zachowana", async () => {
    const [a, b, c] = [
      await join(person("a@example.com")),
      await join(person("b@example.com")),
      await join(person("c@example.com")),
    ];
    const results = await Promise.all([leave(idOf(a)), leave(idOf(b)), leave(idOf(a))]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await status(idOf(c))).body).toMatchObject({ status: "waiting", position: 1 });
  });
});

describe("soldOut w GET /api/events/:id (D24, Z56)", () => {
  it("wszystkie miejsca zajęte → true", async () => {
    await sellOut();
    const res = await apiGetEvent(EVENT_ID);
    expect(res.body).toMatchObject({ soldOut: true, takenSeats: ["1-1", "1-2"] });
  });

  it("wolne miejsce, ale ktoś czeka → true (kolejka zatrzymana)", async () => {
    const { first } = await sellOut();
    await join(person("czeka@example.com"));
    freezeQueue(); // Kolejka stoi: miejsce jest wolne, ale oferta jeszcze nie powstała.
    await expireReservation(first);

    const res = await apiGetEvent(EVENT_ID);
    expect(res.body).toMatchObject({ soldOut: true, takenSeats: ["1-2"] });
  });

  it("zwolnione miejsce bierze kolejka, a nie zwykły klient → 409 SEAT_TAKEN z kolejką (D28, Z56)", async () => {
    const { first } = await sellOut();
    const w1 = await join(person("pierwsza@example.com"));
    await join(person("druga@example.com"));
    await expireReservation(first);

    const stranger = await apiCreate(validBody({ eventId: EVENT_ID, seatId: "1-1" }));
    expect(stranger.status).toBe(409);
    expect(stranger.body).toEqual({ error: "SEAT_TAKEN", message: WAITLIST_SEAT_TAKEN_MESSAGE });
    expect((await status(idOf(w1))).body).toMatchObject({ status: "offered" });
    expect((await apiGetEvent(EVENT_ID)).body).toMatchObject({ soldOut: true, takenSeats: ["1-1", "1-2"] });
  });

  it("po wygaśnięciu bez kolejki → false, miejsce wraca do puli", async () => {
    const { first } = await sellOut();
    await expireReservation(first);
    const res = await apiGetEvent(EVENT_ID);
    expect(res.body).toMatchObject({ soldOut: false, takenSeats: ["1-2"] });
    expect((await apiCreate(validBody({ eventId: EVENT_ID, seatId: "1-1" }))).status).toBe(201);
  });

  it("kurs z wolnymi miejscami i bez kolejki → false", async () => {
    expect((await apiGetEvent(FUTURE_EVENT._id)).body).toMatchObject({ soldOut: false });
  });
});

describe("limit ruchu — kubełek waitlist (Z61)", () => {
  it("po przekroczeniu → 429 RATE_LIMITED z Retry-After; wspólny dla POST, GET i DELETE", async () => {
    process.env.RATE_LIMIT_MAX = "3";
    try {
      const ip = { "x-real-ip": "10.4.4.4" };
      const id = "0".repeat(32);
      expect((await join(person("jan@example.com"), EVENT_ID, ip)).status).toBe(409);
      expect((await status(id, ip)).status).toBe(404);
      expect((await status(id, ip)).status).toBe(404);
      const limited = await status(id, ip);
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ error: "RATE_LIMITED" });
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      // Limit przed walidacją: nawet złe body dostaje 429.
      expect((await join("nie-json", EVENT_ID, ip)).status).toBe(429);
      // Inne IP bez zmian.
      expect((await status(id, { "x-real-ip": "10.4.4.5" })).status).toBe(404);
    } finally {
      process.env.RATE_LIMIT_MAX = "100000";
    }
  });
});
