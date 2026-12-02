// [E4] Szkielet listy oczekujących: jeden szczęśliwy przebieg na zaślepkach (prompt M1).
// Karty A, B i C dopisują swoje testy obok: tests/waitlist.test.ts, tests/offers.test.ts, tests/offer-mail.test.ts.
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as joinRoute } from "@/app/api/events/[id]/waitlist/route";
import { DELETE as leaveRoute, GET as statusRoute } from "@/app/api/waitlist/[id]/route";
import { closeDb, getDb, WAITLIST_COLLECTION } from "@/lib/db";
import { acceptPayment } from "@/lib/payments";
import type { WaitlistEntry, WaitlistResponse } from "@/lib/types";
import {
  apiCreate,
  apiGetEvent,
  apiGetReservation,
  paidSession,
  reservationsCollection,
  resetTestData,
  setTtl,
  validBody,
  WAITLIST_EVENT,
  WAITLIST_TEST_PRICE,
  type ApiResult,
} from "./helpers";

const BASE = "http://localhost:3000";

async function toResult(res: Response): Promise<ApiResult> {
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, text, headers: res.headers };
}

async function join(email: string, customerName = "Ola Kolejkowa"): Promise<ApiResult> {
  const req = new Request(`${BASE}/api/events/x/waitlist`, {
    method: "POST",
    body: JSON.stringify({ email, customerName }),
  });
  return toResult(await joinRoute(req, { params: Promise.resolve({ id: WAITLIST_EVENT._id }) }));
}

async function status(id: string): Promise<ApiResult> {
  return toResult(await statusRoute(new Request(`${BASE}/api/waitlist/x`), { params: Promise.resolve({ id }) }));
}

async function leave(id: string): Promise<ApiResult> {
  const req = new Request(`${BASE}/api/waitlist/x`, { method: "DELETE" });
  return toResult(await leaveRoute(req, { params: Promise.resolve({ id }) }));
}

async function reserveSeat(seatId: string): Promise<string> {
  const res = await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId }));
  expect(res.status).toBe(201);
  return (res.body as { reservationId: string }).reservationId;
}

/** Rezerwacja wygasła ponad 10 s temu (D27) — bez czekania na TTL. */
async function expireReservation(reservationId: string): Promise<void> {
  const reservations = await reservationsCollection();
  await reservations.updateOne(
    { _id: new ObjectId(reservationId) },
    { $set: { expiresAt: new Date(Date.now() - 11_000) } },
  );
}

beforeAll(async () => {
  setTtl(60);
  await resetTestData();
});
afterAll(async () => {
  setTtl(undefined);
  await closeDb();
});

describe("lista oczekujących — szczęśliwy przebieg (szkielet)", () => {
  it("2 miejsca zajęte → zapis → wygaśnięcie → oferta → płatność → done; wypisanie oddaje miejsce do puli", async () => {
    const first = await reserveSeat("1-1");
    const second = await reserveSeat("1-2");

    // Oba miejsca zajęte → kurs wyprzedany (D24).
    const sold = await apiGetEvent(WAITLIST_EVENT._id);
    expect(sold.status).toBe(200);
    expect(sold.body).toMatchObject({ soldOut: true, takenSeats: ["1-1", "1-2"] });

    // Dwie osoby w kolejce, pozycje 1 i 2.
    const w1 = await join("delivered+w1@resend.dev");
    expect(w1.status).toBe(201);
    expect(w1.body).toMatchObject({ position: 1 });
    const w2 = await join("delivered+w2@resend.dev");
    expect(w2.status).toBe(201);
    expect(w2.body).toMatchObject({ position: 2 });
    const w1Id = (w1.body as { waitlistId: string }).waitlistId;
    const w2Id = (w2.body as { waitlistId: string }).waitlistId;
    expect(w1Id).toMatch(/^[0-9a-f]{32}$/);

    // Miejsce 1-1 się zwalnia → oferta dla pierwszej osoby; druga awansuje na pozycję 1.
    await expireReservation(first);
    const offered = await status(w1Id);
    expect(offered.status).toBe(200);
    const offer = offered.body as WaitlistResponse;
    expect(offer).toMatchObject({ waitlistId: w1Id, eventId: WAITLIST_EVENT._id, status: "offered", position: null });
    expect(offer.reservationId).toMatch(/^[0-9a-f]{24}$/);
    expect(new Date(offer.offerExpiresAt!).getTime()).toBeGreaterThan(Date.now());
    expect(offered.body).not.toHaveProperty("email");
    expect(offered.body).not.toHaveProperty("customerName");
    expect((await status(w2Id)).body).toMatchObject({ status: "waiting", position: 1 });

    // Oferta to zwykła rezerwacja z fromWaitlist (D25); mail z ofertą poszedł raz (provider log).
    const reservation = await apiGetReservation(offer.reservationId!);
    expect(reservation.body).toMatchObject({ seatId: "1-1", status: "held", fromWaitlist: true, amount: WAITLIST_TEST_PRICE });
    const entry = await (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION).findOne({ _id: w1Id });
    expect(entry?.offerEmail).toMatchObject({ status: "sent", resendId: "log" });

    // Płatność oferty tą samą funkcją co webhook Stripe → done.
    const code = await acceptPayment(
      paidSession(offer.reservationId!, { amount_total: WAITLIST_TEST_PRICE }),
      Date.now(),
    );
    expect(code).toBeTruthy();
    expect((await status(w1Id)).body).toMatchObject({ status: "done", position: null, reservationId: offer.reservationId });
    expect((await leave(w1Id)).status).toBe(409);

    // Zwalnia się 1-2 → oferta dla drugiej osoby; wypisanie w trakcie oferty oddaje miejsce do puli.
    await expireReservation(second);
    expect((await status(w2Id)).body).toMatchObject({ status: "offered", position: null });
    const left = await leave(w2Id);
    expect(left.status).toBe(200);
    expect(left.body).toMatchObject({ status: "left", position: null });
    expect(left.body).not.toHaveProperty("reservationId");

    const free = await apiGetEvent(WAITLIST_EVENT._id);
    expect(free.body).toMatchObject({ soldOut: false, takenSeats: ["1-1"] });
  });
});
