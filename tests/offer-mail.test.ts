// [E4] Karta C — mail z ofertą (CONTRACT.md §3 „Mail z ofertą”, D29, Z65, Z67, Z68, Z73, Z74). Właściciel: Mateusz.
// Resend zmockowany przez fetch — żaden test nie wysyła prawdziwego maila. Skutek markOfferUndeliverable
// sprawdzamy w bazie: zapis missed (undeliverable), rezerwacja oferty zamknięta.
import { ObjectId } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, RESEND_EVENTS_COLLECTION, WAITLIST_COLLECTION } from "@/lib/db";
import { buildOfferEmail, MAX_EMAIL_ATTEMPTS, retryOfferEmails, sendOfferEmail } from "@/lib/mail";
import type { ResendEventLog, WaitlistEntry } from "@/lib/types";
import { reservationsCollection, resetTestData, WAITLIST_EVENT } from "./helpers";

const fetchMock = vi.fn<typeof fetch>();

let counter = 0;

/** 14:32 w Warszawie (czerwiec, UTC+2) — data w przyszłości, więc oferta jest ważna. */
const OFFER_EXPIRES_AT = new Date("2027-06-01T12:32:00.000Z");

async function waitlistCollection() {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

/** Zapis offered z rezerwacją oferty (held, waitlistId) — tak jak zostawia go processWaitlist. */
async function insertOffer(
  overrides: Partial<WaitlistEntry> = {},
): Promise<{ waitlistId: string; reservationId: string }> {
  counter++;
  const waitlistId = counter.toString(16).padStart(32, "a");
  // Każda oferta na innym miejscu — unikalny indeks aktywnego miejsca (Z1).
  const seatId = overrides.seatId ?? `9-${counter}`;
  const reservationId = new ObjectId();
  const now = new Date();
  await (await reservationsCollection()).insertOne({
    _id: reservationId,
    eventId: WAITLIST_EVENT._id,
    seatId,
    customerName: "Ola Kolejkowa",
    email: `delivered+oferta${counter}@resend.dev`,
    amount: WAITLIST_EVENT.price,
    code: null,
    status: "held",
    active: true,
    createdAt: now,
    expiresAt: overrides.offerExpiresAt ?? OFFER_EXPIRES_AT,
    waitlistId,
  });
  await (await waitlistCollection()).insertOne({
    _id: waitlistId,
    eventId: WAITLIST_EVENT._id,
    customerName: "Ola Kolejkowa",
    email: `delivered+oferta${counter}@resend.dev`,
    seq: counter,
    status: "offered",
    active: true,
    joinedAt: now,
    updatedAt: now,
    reservationId: reservationId.toHexString(),
    seatId,
    offerExpiresAt: OFFER_EXPIRES_AT,
    ...overrides,
  });
  return { waitlistId, reservationId: reservationId.toHexString() };
}

async function entryOf(waitlistId: string) {
  return (await waitlistCollection()).findOne({ _id: waitlistId });
}

async function reservationOf(reservationId: string) {
  return (await reservationsCollection()).findOne({ _id: new ObjectId(reservationId) });
}

function resendResponse(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sentBody(call = 0) {
  return JSON.parse(String(fetchMock.mock.calls[call][1]?.body));
}

/** Oferta zamknięta przez markOfferUndeliverable: missed (undeliverable) i rezerwacja expired. */
async function expectUndeliverable(waitlistId: string, reservationId: string) {
  expect(await entryOf(waitlistId)).toMatchObject({ status: "missed", active: false, missedReason: "undeliverable" });
  expect(await reservationOf(reservationId)).toMatchObject({ status: "expired", active: false });
}

async function expectStillOffered(waitlistId: string, reservationId: string) {
  expect(await entryOf(waitlistId)).toMatchObject({ status: "offered", active: true });
  expect(await reservationOf(reservationId)).toMatchObject({ status: "held", active: true });
}

beforeEach(async () => {
  await resetTestData();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("MAIL_PROVIDER", "resend");
  vi.stubEnv("RESEND_API_KEY", "re_test_dummy");
  vi.stubEnv("MAIL_FROM", "Konduktor <onboarding@resend.dev>");
  vi.stubEnv("APP_URL", "https://konduktor.example");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sendOfferEmail — Resend", () => {
  it("sukces → sent + resendId; Idempotency-Key, tagi, link do rezerwacji, godzina w Europe/Warsaw", async () => {
    fetchMock.mockImplementation(async () => resendResponse(200, { id: "re_offer_1" }));
    const { waitlistId, reservationId } = await insertOffer({ seatId: "1-2" });

    await sendOfferEmail(waitlistId);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe(`offer-${reservationId}`);
    expect(headers.Authorization).toBe("Bearer re_test_dummy");

    const body = sentBody();
    expect(body.to).toEqual([expect.stringMatching(/^delivered\+oferta\d+@resend\.dev$/)]);
    expect(body.from).toBe("Konduktor <onboarding@resend.dev>");
    expect(body.tags).toEqual([
      { name: "kind", value: "offer" },
      { name: "waitlist_id", value: waitlistId },
    ]);
    expect(body.subject).toBe(`Zwolniło się miejsce — ${WAITLIST_EVENT.trainNumber} ${WAITLIST_EVENT.from} → ${WAITLIST_EVENT.to}, zapłać do 14:32`);
    const link = `https://konduktor.example/reservations/${reservationId}`;
    expect(body.text).toContain(link);
    expect(body.html).toContain(`href="${link}"`);
    expect(body.text).toContain("Miejsce czeka na Ciebie do 14:32.");
    expect(body.text).toContain("Wagon 1, miejsce 2");
    expect(body.text).toContain("29,00");
    expect(body.text).toContain("Możesz zapłacić częściowo punktami.");
    expect(body.text).toContain("Jeśli nie zapłacisz do tej godziny, miejsce dostanie następna osoba z kolejki.");
    expect(body.html).not.toMatch(/<img/i);

    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "sent", resendId: "re_offer_1", attempts: 1 });
    await expectStillOffered(waitlistId, reservationId);
  });

  it("2 wywołania po kolei i 5 równoległych → jedno wywołanie Resend (Z68)", async () => {
    fetchMock.mockImplementation(async () => resendResponse(200, { id: "re_offer_once" }));
    const first = await insertOffer();
    await sendOfferEmail(first.waitlistId);
    await sendOfferEmail(first.waitlistId);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    const second = await insertOffer();
    await Promise.all(Array.from({ length: 5 }, () => sendOfferEmail(second.waitlistId)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await entryOf(second.waitlistId))?.offerEmail?.attempts).toBe(1);
  });

  it("429 → retry; po 5 próbach failed i oferta niedoręczona (Z65, Z73)", async () => {
    fetchMock.mockImplementation(async () => resendResponse(429, { name: "rate_limit_exceeded" }));
    const { waitlistId, reservationId } = await insertOffer();

    for (let attempt = 1; attempt < MAX_EMAIL_ATTEMPTS; attempt++) {
      await sendOfferEmail(waitlistId);
      expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "retry", attempts: attempt });
      await expectStillOffered(waitlistId, reservationId);
    }
    await sendOfferEmail(waitlistId);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_EMAIL_ATTEMPTS);
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "failed", attempts: MAX_EMAIL_ATTEMPTS });
    await expectUndeliverable(waitlistId, reservationId);

    // Po failed nikt już nie próbuje.
    await sendOfferEmail(waitlistId);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_EMAIL_ATTEMPTS);
  });

  it("5xx i błąd sieci → retry, oferta dalej ważna", async () => {
    fetchMock.mockImplementationOnce(async () => resendResponse(503));
    const { waitlistId, reservationId } = await insertOffer();
    await sendOfferEmail(waitlistId);
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "retry", lastError: "HTTP 503" });

    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError("fetch failed");
    });
    await sendOfferEmail(waitlistId);
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "retry", attempts: 2 });
    await expectStillOffered(waitlistId, reservationId);
  });

  it("403 (adres spoza testowych) → failed i oferta niedoręczona od razu (Z65)", async () => {
    fetchMock.mockImplementation(async () => resendResponse(403, { name: "validation_error" }));
    const { waitlistId, reservationId } = await insertOffer();
    await sendOfferEmail(waitlistId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "failed", attempts: 1 });
    await expectUndeliverable(waitlistId, reservationId);
  });

  it("409 idempotencji → sent (mail już poszedł z tym kluczem)", async () => {
    fetchMock.mockImplementation(async () => resendResponse(409, { name: "concurrent_idempotent_requests" }));
    const { waitlistId, reservationId } = await insertOffer();
    await sendOfferEmail(waitlistId);
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "sent" });
    await expectStillOffered(waitlistId, reservationId);
  });

  it("brak klucza → failed bez markOfferUndeliverable (awaria konfiguracji, nie adresu)", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const { waitlistId, reservationId } = await insertOffer();
    await sendOfferEmail(waitlistId);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "failed", lastError: "Brak RESEND_API_KEY" });
    await expectStillOffered(waitlistId, reservationId);
  });

  it("brak APP_URL → nie wysyła, failed bez markOfferUndeliverable", async () => {
    vi.stubEnv("APP_URL", "");
    const { waitlistId, reservationId } = await insertOffer();
    await sendOfferEmail(waitlistId);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "failed", lastError: "Brak APP_URL" });
    await expectStillOffered(waitlistId, reservationId);
  });

  it("oferta wygasła albo zapis nie jest offered → nic nie wysyła", async () => {
    fetchMock.mockImplementation(async () => resendResponse(200, { id: "re_x" }));
    const expired = await insertOffer({ offerExpiresAt: new Date(Date.now() - 1000) });
    const waiting = await insertOffer({ status: "waiting" });
    const left = await insertOffer({ status: "left", active: false });
    for (const { waitlistId } of [expired, waiting, left]) {
      await sendOfferEmail(waitlistId);
      expect((await entryOf(waitlistId))?.offerEmail).toBeUndefined();
    }
    await sendOfferEmail("nie-ma-takiego");
    await sendOfferEmail("0".repeat(32));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("imię z <img onerror> trafia do HTML jako tekst (Z74)", async () => {
    fetchMock.mockImplementation(async () => resendResponse(200, { id: "re_xss" }));
    const { waitlistId } = await insertOffer({ customerName: '<img src=x onerror="alert(1)">Ola' });
    await sendOfferEmail(waitlistId);
    const { html } = sentBody();
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;Ola");
  });

  it("odbicie zapisane jako unmatched przed wysyłką → po wysyłce oferta niedoręczona (Z67)", async () => {
    fetchMock.mockImplementation(async () => resendResponse(200, { id: "re_fast_bounce" }));
    const events = (await getDb()).collection<ResendEventLog>(RESEND_EVENTS_COLLECTION);
    await events.insertOne({
      _id: "msg_early",
      type: "email.bounced",
      emailId: "re_fast_bounce",
      outcome: "unmatched",
      receivedAt: new Date(),
    });
    const { waitlistId, reservationId } = await insertOffer();

    await sendOfferEmail(waitlistId);

    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "bounced", resendId: "re_fast_bounce" });
    await expectUndeliverable(waitlistId, reservationId);
    expect(await events.findOne({ _id: "msg_early" })).toMatchObject({ outcome: "offer_undeliverable" });
  });

  it("provider log → bez Resend, sent z resendId log", async () => {
    vi.stubEnv("MAIL_PROVIDER", "log");
    const { waitlistId } = await insertOffer();
    await sendOfferEmail(waitlistId);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await entryOf(waitlistId))?.offerEmail).toMatchObject({ status: "sent", resendId: "log" });
  });
});

describe("retryOfferEmails — zegar", () => {
  it("bierze retry, przerwane sending i oferty bez maila dłużej niż 30 s; pomija świeże i wygasłe", async () => {
    fetchMock.mockImplementation(async () => resendResponse(200, { id: `re_retry_${fetchMock.mock.calls.length}` }));
    const old = new Date(Date.now() - 60_000);
    const retry = await insertOffer({ offerEmail: { status: "retry", attempts: 1, at: old } });
    const stale = await insertOffer({
      offerEmail: { status: "sending", attempts: 1, at: new Date(Date.now() - 3 * 60_000) },
    });
    const forgotten = await insertOffer({ updatedAt: old });
    const fresh = await insertOffer();
    const expired = await insertOffer({ offerExpiresAt: new Date(Date.now() - 1000), updatedAt: old });
    const sending = await insertOffer({ offerEmail: { status: "sending", attempts: 1, at: new Date() } });

    expect(await retryOfferEmails()).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const { waitlistId } of [retry, stale, forgotten]) {
      expect((await entryOf(waitlistId))?.offerEmail?.status).toBe("sent");
    }
    expect((await entryOf(fresh.waitlistId))?.offerEmail).toBeUndefined();
    expect((await entryOf(expired.waitlistId))?.offerEmail).toBeUndefined();
    expect((await entryOf(sending.waitlistId))?.offerEmail?.status).toBe("sending");
  });
});

describe("buildOfferEmail", () => {
  it("bez obrazków, wersja text obok html, link z baseUrl", () => {
    const content = buildOfferEmail(
      { customerName: "Jan & Ola", seatId: "1-1", reservationId: "a".repeat(24), offerExpiresAt: OFFER_EXPIRES_AT },
      WAITLIST_EVENT,
      "https://konduktor.example",
    );
    expect(content.html).toContain("Jan &amp; Ola");
    expect(content.text).toContain("Jan & Ola");
    expect(content.text).toContain(`https://konduktor.example/reservations/${"a".repeat(24)}`);
    expect(content.html).not.toMatch(/<img/i);
  });
});
