// [E5] Karta A — API partnera: klucz, limit 60/min, format D35, rezerwacje, Idempotency-Key, potwierdzenie,
// odczyt, checkout publiczny. CONTRACT.md §0c D34–D40, D45, §3 „Partnerzy — szczegóły”, Z76–Z81, Z92–Z94.
import { createHash } from "node:crypto";
import { Collection, ObjectId } from "mongodb";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as unknownPath } from "@/app/api/partner/v1/[...path]/route";
import * as eventsModule from "@/app/api/partner/v1/events/route";
import * as eventModule from "@/app/api/partner/v1/events/[id]/route";
import * as confirmModule from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import * as reservationModule from "@/app/api/partner/v1/reservations/[id]/route";
import * as reservationsModule from "@/app/api/partner/v1/reservations/route";
import * as webhookModule from "@/app/api/partner/v1/webhooks/[id]/route";
import * as webhooksModule from "@/app/api/partner/v1/webhooks/route";
import { GET as eventsRoute } from "@/app/api/partner/v1/events/route";
import { GET as eventRoute } from "@/app/api/partner/v1/events/[id]/route";
import { POST as confirmRoute } from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import { GET as reservationRoute } from "@/app/api/partner/v1/reservations/[id]/route";
import { POST as reserveRoute } from "@/app/api/partner/v1/reservations/route";
import { POST as publicCheckout } from "@/app/api/reservations/[id]/checkout/route";
import { getDb, PARTNER_IDEMPOTENCY_COLLECTION, PARTNERS_COLLECTION } from "@/lib/db";
import { requestHash } from "@/lib/idempotency";
import { PARTNER_MAX_HELD, reservePartnerSeat } from "@/lib/partner";
import { PARTNER_RATE_LIMIT } from "@/lib/partnerAuth";
import { RATE_LIMITS_COLLECTION } from "@/lib/rateLimit";
import { WAITLIST_SEAT_TAKEN_MESSAGE } from "@/lib/reservations";
import type { Partner, PartnerIdempotencyRecord } from "@/lib/types";
import { joinWaitlist } from "@/lib/waitlist";
import {
  apiCreate,
  createTestPartner,
  FUTURE_EVENT,
  partnerCall,
  reservationsCollection,
  resetTestData,
  type ApiResult,
  validBody,
  WAITLIST_EVENT,
} from "./helpers";

let keyA: string;
let keyB: string;
let partnerA: Partner;

beforeEach(async () => {
  await resetTestData();
  ({ key: keyA, partner: partnerA } = await createTestPartner("partner-test-a", "Partner A"));
  keyB = (await createTestPartner("partner-test-b", "Partner B")).key;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.RATE_LIMIT_MAX = "100000";
});

afterAll(async () => {
  await resetTestData();
});

// --- Wywołania ---

const listEvents = (key: string | null, headers?: Record<string, string>, path = "/api/partner/v1/events") =>
  partnerCall(eventsRoute, { key, headers, path });

function reserve(key: string, body: unknown, headers?: Record<string, string>) {
  return partnerCall(reserveRoute, { key, method: "POST", path: "/api/partner/v1/reservations", body, headers });
}

const confirm = (key: string, id: string) =>
  partnerCall(confirmRoute, { key, method: "POST", path: `/api/partner/v1/reservations/${id}/confirm`, params: { id } });

const getOwn = (key: string, id: string) => partnerCall(reservationRoute, { key, params: { id } });

/** Poprawne body na FUTURE_EVENT; seatId i dane klienta unikalne, o ile nie podane. */
function seat(seatId: string, overrides: Record<string, unknown> = {}) {
  return validBody({ eventId: FUTURE_EVENT._id, seatId, ...overrides });
}

function idOf(res: ApiResult): string {
  return (res.body as { reservationId: string }).reservationId;
}

function errorOf(res: ApiResult): { code: string; message: string } {
  return (res.body as { error: { code: string; message: string } }).error;
}

/** Format D35: { error: { code, message } } i nic więcej, bez cache. */
function expectPartnerError(res: ApiResult, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({ error: { code, message: expect.any(String) } });
  expect(res.headers.get("cache-control")).toBe("no-store");
}

async function findReservation(id: string) {
  return (await reservationsCollection()).findOne({ _id: new ObjectId(id) });
}

// --- Uwierzytelnienie (D34, Z76) ---

describe("uwierzytelnienie — tylko Authorization: Bearer <klucz>", () => {
  it.each<[string, () => { key: string | null; headers?: Record<string, string>; path?: string }]>([
    ["brak nagłówka", () => ({ key: null })],
    ['samo "Bearer"', () => ({ key: null, headers: { Authorization: "Bearer" } })],
    ["dwie spacje", () => ({ key: null, headers: { Authorization: `Bearer  ${keyA}` } })],
    ["dodatkowy token", () => ({ key: null, headers: { Authorization: `Bearer ${keyA} extra` } })],
    ["Basic", () => ({ key: null, headers: { Authorization: `Basic ${Buffer.from(`${keyA}:`).toString("base64")}` } })],
    ["inny schemat", () => ({ key: null, headers: { Authorization: `Token ${keyA}` } })],
    ["zły format", () => ({ key: "knd_test_xyz" })],
    ["wielkie litery w kluczu", () => ({ key: keyA.toUpperCase() })],
    ["nieznany klucz", () => ({ key: `knd_test_${"0".repeat(32)}` })],
    ["klucz w ?key=", () => ({ key: null, path: `/api/partner/v1/events?key=${keyA}` })],
    ["klucz w X-Api-Key", () => ({ key: null, headers: { "X-Api-Key": keyA } })],
  ])("%s → 401 z identycznym body i WWW-Authenticate: Bearer", async (_label, make) => {
    const { key, headers, path } = make();
    const res = await listEvents(key, headers, path);
    expectPartnerError(res, 401, "UNAUTHORIZED");
    expect(res.text).toBe('{"error":{"code":"UNAUTHORIZED","message":"Brak albo nieprawidłowy klucz API."}}');
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(res.headers.get("x-ratelimit-limit")).toBeNull();
  });

  it("wyłączony partner → ten sam 401", async () => {
    await (await getDb()).collection<Partner>(PARTNERS_COLLECTION).updateOne({ _id: partnerA._id }, { $set: { active: false } });
    const res = await listEvents(keyA);
    expect(res.status).toBe(401);
    expect(res.text).toBe('{"error":{"code":"UNAUTHORIZED","message":"Brak albo nieprawidłowy klucz API."}}');
  });

  it("schemat bez względu na wielkość liter: bearer / BEARER → 200", async () => {
    expect((await listEvents(null, { Authorization: `bearer ${keyA}` })).status).toBe(200);
    expect((await listEvents(null, { Authorization: `BEARER ${keyA}` })).status).toBe(200);
  });

  it("41. zły klucz z jednego IP w 10 s → 429 (D35); poprawny klucz z tego IP dalej 200", async () => {
    process.env.RATE_LIMIT_MAX = "40";
    const ip = { "x-real-ip": "10.55.0.1" };
    const bad = `knd_test_${"f".repeat(32)}`;
    for (let i = 0; i < 40; i++) expect((await listEvents(bad, ip)).status).toBe(401);
    const limited = await listEvents(bad, ip);
    expectPartnerError(limited, 429, "RATE_LIMITED");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Limit IP liczy tylko porażki — poprawny klucz z tego samego adresu nie jest blokowany (D36).
    expect((await listEvents(keyA, ip)).status).toBe(200);
  });
});

// --- Limit partnera (D36, Z78) ---

describe("limit 60 żądań na minutę na klucz", () => {
  it("60 → 200 z malejącym X-RateLimit-Remaining, 61. → 429; drugi klucz w tym czasie 200", async () => {
    const remaining: number[] = [];
    for (let i = 0; i < PARTNER_RATE_LIMIT; i++) {
      const res = await listEvents(keyA);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-limit")).toBe("60");
      remaining.push(Number(res.headers.get("x-ratelimit-remaining")));
    }
    expect(remaining[0]).toBe(59);
    expect(remaining.at(-1)).toBe(0);

    const limited = await listEvents(keyA);
    expectPartnerError(limited, 429, "RATE_LIMITED");
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(limited.headers.get("x-ratelimit-limit")).toBe("60");
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    const other = await listEvents(keyB);
    expect(other.status).toBe(200);
    expect(other.headers.get("x-ratelimit-remaining")).toBe("59");
  });

  it("429 nie zużywa miejsca; po przesunięciu okna (hits starsze niż 60 s) znowu 200", async () => {
    for (let i = 0; i < PARTNER_RATE_LIMIT; i++) await listEvents(keyA);
    for (let i = 0; i < 5; i++) expect((await listEvents(keyA)).status).toBe(429);

    const limits = (await getDb()).collection<{ _id: string; hits: Date[] }>(RATE_LIMITS_COLLECTION);
    const doc = await limits.findOne({ _id: `partner:${partnerA._id}` });
    expect(doc?.hits).toHaveLength(PARTNER_RATE_LIMIT);

    // Połowa hitów wypada z okna → 30 wolnych miejsc.
    const old = new Date(Date.now() - 61_000);
    await limits.updateOne({ _id: `partner:${partnerA._id}` }, { $set: { hits: [...Array(30).fill(old), ...doc!.hits.slice(30)] } });
    const again = await listEvents(keyA);
    expect(again.status).toBe(200);
    expect(again.headers.get("x-ratelimit-remaining")).toBe("29");
  });

  it("4xx też się liczy (nieznana ścieżka), a Retry-After wynika z najstarszego hitu", async () => {
    for (let i = 0; i < PARTNER_RATE_LIMIT; i++) {
      await partnerCall(unknownPath, { key: keyA, params: { path: ["nie-ma"] } });
    }
    const limits = (await getDb()).collection<{ _id: string; hits: Date[] }>(RATE_LIMITS_COLLECTION);
    const doc = await limits.findOne({ _id: `partner:${partnerA._id}` });
    const hits = doc!.hits.map((hit) => (hit === doc!.hits[0] ? new Date(Date.now() - 50_000) : hit));
    await limits.updateOne({ _id: doc!._id }, { $set: { hits } });
    const limited = await listEvents(keyA);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(10);
  });

  it("70 równoległych → dokładnie 60 przepuszczonych", async () => {
    const results = await Promise.all(Array.from({ length: 70 }, () => listEvents(keyA)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(60);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
  });
});

// --- Format D35 ---

describe("format błędów D35", () => {
  it("400, 404 (kurs i nieznana ścieżka), 409, 500 — { error: { code, message } } z X-RateLimit-*", async () => {
    expectPartnerError(await reserve(keyA, "nie-json"), 400, "VALIDATION_ERROR");
    const noEvent = await partnerCall(eventRoute, { key: keyA, params: { id: "nie-ma-takiego" } });
    expectPartnerError(noEvent, 404, "EVENT_NOT_FOUND");
    expect(noEvent.headers.get("x-ratelimit-remaining")).toBe("58");

    const unknown = await partnerCall(unknownPath, { key: keyA, params: { path: ["tickets", "x"] } });
    expectPartnerError(unknown, 404, "NOT_FOUND");
    expect(errorOf(unknown).message).toBe("Nie ma takiego endpointu.");
    // Nieznana ścieżka bez klucza → najpierw 401 (po auth i limicie).
    expectPartnerError(await partnerCall(unknownPath, { key: null, params: { path: ["x"] } }), 401, "UNAUTHORIZED");

    await apiCreate(seat("1-1"));
    expectPartnerError(await reserve(keyA, seat("1-1")), 409, "SEAT_TAKEN");

    // Awaria tylko przy liście kursów — findOne (uwierzytelnienie) w driverze też woła find().
    const originalFind = Collection.prototype.find;
    vi.spyOn(Collection.prototype, "find").mockImplementation(function (this: Collection, ...args: unknown[]) {
      if (this.collectionName === "events") throw new Error("MongoNetworkError: tajne szczegóły");
      return (originalFind as (...a: unknown[]) => ReturnType<Collection["find"]>).apply(this, args);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const crashed = await listEvents(keyA);
    expectPartnerError(crashed, 500, "INTERNAL_ERROR");
    expect(crashed.text).not.toContain("tajne");
    expect(crashed.headers.get("x-ratelimit-limit")).toBe("60");
  });

  it("410 po wygaśnięciu i 429 — ten sam kształt", async () => {
    const created = await reserve(keyA, seat("1-2"));
    await (await reservationsCollection()).updateOne({ _id: new ObjectId(idOf(created)) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expectPartnerError(await confirm(keyA, idOf(created)), 410, "RESERVATION_EXPIRED");

    for (let i = 0; i < PARTNER_RATE_LIMIT; i++) await listEvents(keyB);
    expectPartnerError(await listEvents(keyB), 429, "RATE_LIMITED");
  });
});

// --- Kursy ---

describe("nieobsługiwana metoda → 405 METHOD_NOT_ALLOWED w formacie D35", () => {
  type RouteModule = Record<string, unknown>;
  const ALL = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
  const ROUTES: [string, RouteModule, string[], Record<string, string>][] = [
    ["/api/partner/v1/events", eventsModule, ["GET"], {}],
    ["/api/partner/v1/events/:id", eventModule, ["GET"], { id: "test-future" }],
    ["/api/partner/v1/reservations", reservationsModule, ["POST"], {}],
    ["/api/partner/v1/reservations/:id", reservationModule, ["GET"], { id: "0".repeat(24) }],
    ["/api/partner/v1/reservations/:id/confirm", confirmModule, ["POST"], { id: "0".repeat(24) }],
    ["/api/partner/v1/webhooks", webhooksModule, ["POST"], {}],
    ["/api/partner/v1/webhooks/:id", webhookModule, ["DELETE"], { id: `wh_${"0".repeat(32)}` }],
  ];
  type Handler = Parameters<typeof partnerCall>[0];

  it.each(ROUTES)("%s: każda inna metoda → 405 z Allow, po uwierzytelnieniu i limicie", async (path, mod, allowed, params) => {
    const others = ALL.filter((method) => !allowed.includes(method));
    // Każdy route eksportuje wszystkie metody — Next nie odpowie już pustym 405.
    for (const method of ALL) expect(typeof mod[method]).toBe("function");
    for (const method of others) {
      const res = await partnerCall(mod[method] as Handler, { key: keyA, method, path, params });
      expectPartnerError(res, 405, "METHOD_NOT_ALLOWED");
      expect(res.headers.get("allow")).toBe(allowed.join(", "));
      expect(errorOf(res).message).toBe(`Ten endpoint obsługuje tylko: ${allowed.join(", ")}.`);
      expect(res.headers.get("x-ratelimit-limit")).toBe("60");
      // Bez klucza → najpierw 401, jak na każdym endpoincie partnera.
      const anonymous = await partnerCall(mod[method] as Handler, { key: null, method, path, params });
      expectPartnerError(anonymous, 401, "UNAUTHORIZED");
    }
  });
});

describe("GET /events i /events/:id — te same dane co publiczne API", () => {
  it("lista kursów i szczegóły z soldOut", async () => {
    const list = await listEvents(keyA);
    expect(list.status).toBe(200);
    expect((list.body as { _id: string }[]).map((e) => e._id)).toEqual(expect.arrayContaining([FUTURE_EVENT._id]));
    const details = await partnerCall(eventRoute, { key: keyA, params: { id: FUTURE_EVENT._id } });
    expect(details.body).toEqual({ event: FUTURE_EVENT, takenSeats: [], soldOut: false });
  });
});

// --- Rezerwacje (D37, D40, D45) ---

describe("POST /reservations", () => {
  it("walidacja jak w publicznym API — te same komunikaty", async () => {
    for (const body of [
      {},
      seat("1-1", { email: "to-nie-mail" }),
      seat("1-1", { customerName: "x".repeat(101) }),
      seat("1-1", { seatId: 7 }),
      seat("1-1", { eventId: { $ne: null } }),
    ]) {
      const partner = await reserve(keyA, body);
      const pub = await apiCreate(body);
      expectPartnerError(partner, 400, "VALIDATION_ERROR");
      expect(errorOf(partner).message).toBe((pub.body as { message: string }).message);
    }
    expectPartnerError(await reserve(keyA, "[]"), 400, "VALIDATION_ERROR");
    expectPartnerError(await reserve(keyA, JSON.stringify({ ...seat("1-1"), pad: "x".repeat(11 * 1024) })), 400, "VALIDATION_ERROR");
    expectPartnerError(await reserve(keyA, seat("9-99")), 400, "INVALID_SEAT");
    expect(await (await reservationsCollection()).countDocuments({})).toBe(0);
  });

  it("201 { reservationId, expiresAt }; partnerId / channel / amount z body ignorowane (Z93)", async () => {
    const res = await reserve(keyA, seat("1-3", { partnerId: "partner-test-b", channel: "mcp", amount: 1 }));
    expect(res.status).toBe(201);
    expect(Object.keys(res.body as object).sort()).toEqual(["expiresAt", "reservationId"]);
    const doc = await findReservation(idOf(res));
    expect(doc).toMatchObject({ partner: { id: "partner-test-a", channel: "api" }, amount: FUTURE_EVENT.price, status: "held" });
  });

  it("D6 tego samego partnera → 200; te same dane przez partner-b albo publiczne API → 409 (D37)", async () => {
    const body = seat("1-4");
    const first = await reserve(keyA, body);
    const again = await reserve(keyA, body);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(idOf(again)).toBe(idOf(first));
    expectPartnerError(await reserve(keyB, body), 409, "SEAT_TAKEN");
    expect((await apiCreate(body)).status).toBe(409);
  });

  it("kolejka D28 → 409 SEAT_TAKEN z komunikatem kolejki", async () => {
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-1" }));
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-2" }));
    await joinWaitlist(WAITLIST_EVENT._id, { customerName: "Ola", email: "ola-kolejka@example.com" });
    await joinWaitlist(WAITLIST_EVENT._id, { customerName: "Ewa", email: "ewa-kolejka@example.com" });
    await (await reservationsCollection()).updateOne(
      { eventId: WAITLIST_EVENT._id, seatId: "1-1" },
      { $set: { expiresAt: new Date(Date.now() - 11_000) } },
    );
    const res = await reserve(keyA, validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-1" }));
    expectPartnerError(res, 409, "SEAT_TAKEN");
    expect(errorOf(res).message).toBe(WAITLIST_SEAT_TAKEN_MESSAGE);
  });

  it(`${PARTNER_MAX_HELD + 1}. nieopłacona → 409 PARTNER_HOLD_LIMIT; po potwierdzeniu jednej znowu można`, async () => {
    const ids: string[] = [];
    for (let i = 1; i <= PARTNER_MAX_HELD; i++) {
      // 20 miejsc w wagonie 1, potem 2-1…2-10; API i MCP liczą się razem (D45).
      const seatId = i <= 20 ? `1-${i}` : `2-${i - 20}`;
      const result = await reservePartnerSeat(partnerA, seat(seatId), i % 2 ? "api" : "mcp");
      if (!result.ok) throw new Error(result.code);
      ids.push(result.reservationId);
    }
    const limited = await reserve(keyA, seat("2-20"));
    expectPartnerError(limited, 409, "PARTNER_HOLD_LIMIT");
    expect(errorOf(limited).message).toBe("Masz już 30 nieopłaconych rezerwacji — potwierdź albo poczekaj, aż wygasną.");
    // Limit jest na partnera — partner-b rezerwuje normalnie.
    expect((await reserve(keyB, seat("2-19"))).status).toBe(201);

    expect((await confirm(keyA, ids[0])).status).toBe(200);
    expect((await reserve(keyA, seat("2-20"))).status).toBe(201);
  });
});

// --- Idempotency-Key (D39, Z79) ---

describe("Idempotency-Key", () => {
  const withKey = (key: string) => ({ "Idempotency-Key": key });

  it("powtórka → ten sam status 201, ta sama treść, Idempotent-Replayed; jedna rezerwacja", async () => {
    const body = seat("1-5");
    const first = await reserve(keyA, body, withKey("zam-1"));
    const second = await reserve(keyA, body, withKey("zam-1"));
    expect(first.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(second.text).toBe(first.text);
    expect(second.headers.get("cache-control")).toBe("no-store");
    expect(await (await reservationsCollection()).countDocuments({})).toBe(1);
  });

  it("inna treść → 400 IDEMPOTENCY_KEY_REUSED", async () => {
    await reserve(keyA, seat("1-6"), withKey("zam-2"));
    expectPartnerError(await reserve(keyA, seat("1-7"), withKey("zam-2")), 400, "IDEMPOTENCY_KEY_REUSED");
  });

  it("ten sam body z innym układem spacji i kolejnością pól → replay", async () => {
    const body = { eventId: FUTURE_EVENT._id, seatId: "1-8", customerName: "Jan Kowalski", email: "jan.k@example.com" };
    const first = await reserve(keyA, JSON.stringify(body), withKey("zam-3"));
    const reordered = `{ "email" : "jan.k@example.com",\n  "seatId":"1-8", "customerName": "Jan Kowalski",   "eventId": "${FUTURE_EVENT._id}" }`;
    const second = await reserve(keyA, reordered, withKey("zam-3"));
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(idOf(second)).toBe(idOf(first));
    expect(requestHash(body)).toBe(requestHash(JSON.parse(reordered)));
  });

  it("10 równoległych z tym samym kluczem → jedna rezerwacja, reszta replay albo 409 IN_PROGRESS", async () => {
    const body = seat("1-9");
    const results = await Promise.all(Array.from({ length: 10 }, () => reserve(keyA, body, withKey("zam-4"))));
    expect(await (await reservationsCollection()).countDocuments({})).toBe(1);
    const fresh = results.filter((r) => r.status === 201 && !r.headers.get("idempotent-replayed"));
    expect(fresh).toHaveLength(1);
    for (const r of results) {
      if (r.status === 409) {
        expect(errorOf(r).code).toBe("IDEMPOTENCY_IN_PROGRESS");
        expect(r.headers.get("retry-after")).toBe("1");
      } else {
        expect(r.status).toBe(201);
        expect(idOf(r)).toBe(idOf(fresh[0]));
      }
    }
    // Po zakończeniu pierwszego powtórka zawsze daje zapisany wynik.
    expect((await reserve(keyA, body, withKey("zam-4"))).headers.get("idempotent-replayed")).toBe("true");
  });

  it("ten sam klucz u partner-b → osobny klucz", async () => {
    const a = await reserve(keyA, seat("1-10"), withKey("wspolny"));
    const b = await reserve(keyB, seat("1-11"), withKey("wspolny"));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get("idempotent-replayed")).toBeNull();
    expect(idOf(b)).not.toBe(idOf(a));
  });

  it("409 SEAT_TAKEN zapisany i odtworzony, nawet gdy miejsce się zwolni", async () => {
    const taken = await apiCreate(seat("1-12"));
    const body = seat("1-12");
    expectPartnerError(await reserve(keyA, body, withKey("zam-5")), 409, "SEAT_TAKEN");
    await (await reservationsCollection()).deleteOne({ _id: new ObjectId((taken.body as { reservationId: string }).reservationId) });
    const replayed = await reserve(keyA, body, withKey("zam-5"));
    expectPartnerError(replayed, 409, "SEAT_TAKEN");
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
  });

  it("409 PARTNER_HOLD_LIMIT nie jest zapisany — po potwierdzeniu ten sam klucz rezerwuje (jak radzi /docs)", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= PARTNER_MAX_HELD; i++) {
      const result = await reservePartnerSeat(partnerA, seat(i <= 20 ? `1-${i}` : `2-${i - 20}`), "api");
      if (!result.ok) throw new Error(result.code);
      ids.push(result.reservationId);
    }
    const body = seat("2-20");
    const limited = await reserve(keyA, body, withKey("zam-limit"));
    expectPartnerError(limited, 409, "PARTNER_HOLD_LIMIT");
    expect(await (await getDb()).collection(PARTNER_IDEMPOTENCY_COLLECTION).countDocuments({})).toBe(0);
    // Limit wciąż pełny → ponowienie wykonuje się od nowa (nie replay) i znowu odmawia.
    const stillLimited = await reserve(keyA, body, withKey("zam-limit"));
    expectPartnerError(stillLimited, 409, "PARTNER_HOLD_LIMIT");
    expect(stillLimited.headers.get("idempotent-replayed")).toBeNull();

    expect((await confirm(keyA, ids[0])).status).toBe(200);
    const retried = await reserve(keyA, body, withKey("zam-limit"));
    expect(retried.status).toBe(201);
    expect(retried.headers.get("idempotent-replayed")).toBeNull();
    // Od teraz klucz pamięta sukces.
    const replayed = await reserve(keyA, body, withKey("zam-limit"));
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
    expect(idOf(replayed)).toBe(idOf(retried));
  });

  it("400 walidacji nie jest zapisany — ten sam klucz z poprawnym body działa", async () => {
    expectPartnerError(await reserve(keyA, seat("1-13", { email: "zly" }), withKey("zam-6")), 400, "VALIDATION_ERROR");
    expect((await reserve(keyA, seat("1-13"), withKey("zam-6"))).status).toBe(201);
    expect(await (await getDb()).collection(PARTNER_IDEMPOTENCY_COLLECTION).countDocuments({})).toBe(1);
  });

  it("zły nagłówek (spacja, polskie znaki, 256 znaków, pusty) → 400 VALIDATION_ERROR", async () => {
    for (const key of ["ma spacje", "zamówienie", "x".repeat(256), ""]) {
      expectPartnerError(await reserve(keyA, seat("1-14"), withKey(key)), 400, "VALIDATION_ERROR");
    }
    expect((await reserve(keyA, seat("1-14"), withKey("x".repeat(255)))).status).toBe(201);
  });

  it("pending w trakcie → 409 IN_PROGRESS; pending po lockUntil → przejęty i wykonany", async () => {
    const body = seat("1-15");
    const store = (await getDb()).collection<PartnerIdempotencyRecord>(PARTNER_IDEMPOTENCY_COLLECTION);
    const id = (key: string) => `${partnerA._id}:${createHash("sha256").update(key).digest("hex")}`;
    const now = Date.now();
    const pending = (key: string, lockUntil: number): PartnerIdempotencyRecord => ({
      _id: id(key),
      partnerId: partnerA._id,
      requestHash: requestHash(body),
      status: "pending",
      lockUntil: new Date(lockUntil),
      createdAt: new Date(now),
      expiresAt: new Date(now + 24 * 3600_000),
    });
    await store.insertMany([pending("trwa", now + 30_000), pending("padl", now - 1_000)]);

    expectPartnerError(await reserve(keyA, body, withKey("trwa")), 409, "IDEMPOTENCY_IN_PROGRESS");
    const takenOver = await reserve(keyA, body, withKey("padl"));
    expect(takenOver.status).toBe(201);
    expect(await store.findOne({ _id: id("padl") })).toMatchObject({ status: "done", response: { status: 201 } });
  });
});

// --- Potwierdzenie (D38, Z80, Z81) ---

describe("POST /reservations/:id/confirm", () => {
  it("200 { code }; drugi raz ten sam kod; bez maila i bez punktów", async () => {
    const id = idOf(await reserve(keyA, seat("2-1")));
    const first = await confirm(keyA, id);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ code: expect.stringMatching(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/) });
    const again = await confirm(keyA, id);
    expect(again.body).toEqual(first.body);

    const doc = await findReservation(id);
    expect(doc).toMatchObject({
      status: "paid",
      active: true,
      code: (first.body as { code: string }).code,
      pointsUsed: 0,
      cardAmount: FUTURE_EVENT.price,
      pointsEarned: 0,
      ticketEmail: { status: "skipped", attempts: 0 },
    });
    expect(doc?.partner?.confirmedAt).toBeInstanceOf(Date);
    expect(doc?.paidAt).toBeInstanceOf(Date);
    expect(doc?.loyalty).toBeUndefined();
  });

  it("10 równoległych → jeden kod", async () => {
    const id = idOf(await reserve(keyA, seat("2-2")));
    const results = await Promise.all(Array.from({ length: 10 }, () => confirm(keyA, id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => (r.body as { code: string }).code)).size).toBe(1);
  });

  it("po expiresAt → 410; cudza, publiczna i zły id → 404", async () => {
    const id = idOf(await reserve(keyA, seat("2-3")));
    expectPartnerError(await confirm(keyB, id), 404, "RESERVATION_NOT_FOUND");
    await (await reservationsCollection()).updateOne({ _id: new ObjectId(id) }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    expectPartnerError(await confirm(keyA, id), 410, "RESERVATION_EXPIRED");

    const pub = await apiCreate(seat("2-4"));
    expectPartnerError(await confirm(keyA, (pub.body as { reservationId: string }).reservationId), 404, "RESERVATION_NOT_FOUND");
    for (const bad of ["abc", "0".repeat(24), '{"$ne":null}']) {
      expectPartnerError(await confirm(keyA, bad), 404, "RESERVATION_NOT_FOUND");
    }
  });

  it("rezerwacja z asystenta (channel mcp) → 409 ASSISTANT_RESERVATION", async () => {
    const mcp = await reservePartnerSeat(partnerA, seat("2-5"), "mcp");
    if (!mcp.ok) throw new Error(mcp.code);
    const res = await confirm(keyA, mcp.reservationId);
    expectPartnerError(res, 409, "ASSISTANT_RESERVATION");
    expect((await findReservation(mcp.reservationId))?.status).toBe("held");
  });
});

// --- Odczyt (D37, Z77) ---

describe("GET /reservations/:id", () => {
  it("własna → pola z §3 bez e-maila i imienia; po potwierdzeniu z kodem", async () => {
    const body = seat("2-6", { customerName: "Tajne Nazwisko", email: "tajny@example.com" });
    const id = idOf(await reserve(keyA, body));
    const held = await getOwn(keyA, id);
    expect(held.status).toBe(200);
    expect(Object.keys(held.body as object).sort()).toEqual(["eventId", "expiresAt", "reservationId", "seatId", "status"]);
    expect(held.body).toMatchObject({ reservationId: id, eventId: FUTURE_EVENT._id, seatId: "2-6", status: "held" });
    expect(held.text).not.toContain("tajny");
    expect(held.text).not.toContain("Tajne");

    const { code } = (await confirm(keyA, id)).body as { code: string };
    expect((await getOwn(keyA, id)).body).toMatchObject({ status: "paid", code });
  });

  it("cudza, publiczna i zły id → 404", async () => {
    const id = idOf(await reserve(keyA, seat("2-7")));
    expectPartnerError(await getOwn(keyB, id), 404, "RESERVATION_NOT_FOUND");
    const pub = await apiCreate(seat("2-8"));
    expectPartnerError(await getOwn(keyA, (pub.body as { reservationId: string }).reservationId), 404, "RESERVATION_NOT_FOUND");
    for (const bad of ["abc", id.toUpperCase(), "0".repeat(24)]) {
      expectPartnerError(await getOwn(keyA, bad), 404, "RESERVATION_NOT_FOUND");
    }
  });
});

// --- Checkout publiczny (D38) ---

describe("publiczny checkout rezerwacji partnera", () => {
  it("→ 409 PARTNER_RESERVATION w formacie publicznym, bez Stripe", async () => {
    const id = idOf(await reserve(keyA, seat("2-9")));
    const res = await publicCheckout(new Request(`http://localhost:3000/api/reservations/${id}/checkout`, { method: "POST" }), {
      params: Promise.resolve({ id }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "PARTNER_RESERVATION",
      message: "Tę rezerwację opłaca partner, u którego została złożona.",
    });
    expect((await findReservation(id))?.payment).toBeUndefined();
  });
});
