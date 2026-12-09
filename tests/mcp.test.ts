// [E5] Serwer MCP (karta C) — CONTRACT.md D44, §3 „MCP — narzędzia”, §7 Z78, Z81, Z89–Z93. Właściciel: Mateusz.
// Prawdziwe żądania JSON-RPC przez handler route'a /api/mcp (Accept: application/json, text/event-stream).
import { ObjectId } from "mongodb";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE as mcpDelete, GET as mcpGet, POST as mcpPost } from "@/app/api/mcp/route";
import { POST as confirmRoute } from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import { GET as partnerEventsRoute } from "@/app/api/partner/v1/events/route";
import { getDb } from "@/lib/db";
import { EVENTS_COLLECTION } from "@/lib/events";
import type { TrainEvent, Wagon } from "@/lib/types";
import {
  apiCreate,
  createTestPartner,
  DEPARTED_EVENT,
  FUTURE_EVENT,
  mcpCall,
  partnerCall,
  payReservation,
  reservationsCollection,
  resetTestData,
  validBody,
  WAITLIST_EVENT,
} from "./helpers";

// Wyjątek w partner.ts na żądanie testu (Z91) — reszta modułu prawdziwa.
const failures = vi.hoisted(() => ({ getPartnerEvents: false }));
vi.mock("@/lib/partner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/partner")>();
  return {
    ...actual,
    getPartnerEvents: async () => {
      if (failures.getPartnerEvents) throw new Error("boom: sekretny szczegół z bazy");
      return actual.getPartnerEvents();
    },
  };
});

const APP_URL = "https://konduktor.test";
const WAGONS: Wagon[] = [{ number: 1, seats: 8 }];

/** Kursy z prawdziwymi datami — search_events filtruje po dniu w Europe/Warsaw. */
function mcpEvent(id: string, title: string, startsAt: string, extra: Partial<TrainEvent> = {}): TrainEvent {
  return {
    _id: id,
    title,
    trainNumber: title.split(" ").slice(0, 2).join(" "),
    price: 8900,
    from: title.split(" → ")[0].split(" ").slice(2).join(" "),
    to: title.split(" → ")[1],
    startsAt,
    arrivesAt: new Date(new Date(startsAt).getTime() + 2 * 3600_000).toISOString(),
    wagons: WAGONS,
    seats: WAGONS.flatMap((w) => Array.from({ length: w.seats }, (_, i) => `${w.number}-${i + 1}`)),
    ...extra,
  };
}

const KRAKOW = mcpEvent("mcp-krakow", "IC 1500 Warszawa Centralna → Kraków Główny", "2027-06-04T06:15:00.000Z");
const GDANSK = mcpEvent("mcp-gdansk", "EIP 5300 Gdańsk Główny → Warszawa Centralna", "2027-06-04T12:05:00.000Z");
// 22:30Z = 00:30 5 czerwca w Warszawie — inny dzień niż w UTC.
const NIGHT = mcpEvent("mcp-night", "TLK 8100 Łódź Fabryczna → Przemyśl Główny", "2027-06-04T22:30:00.000Z");
const MCP_EVENTS = [KRAKOW, GDANSK, NIGHT];

let keyA: string;
let keyB: string;

type ToolCallResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

async function callTool(key: string | null, name: string, args: Record<string, unknown> = {}) {
  const res = await mcpCall(mcpPost, key, "tools/call", { name, arguments: args });
  const rpc = res.rpc as { result?: ToolCallResult; error?: { code: number; message: string } };
  return { status: res.status, result: rpc?.result, error: rpc?.error, text: res.text };
}

/** Wynik narzędzia bez błędu — structuredContent i ten sam JSON w content[0].text (§3). */
async function okTool<T = Record<string, unknown>>(key: string, name: string, args: Record<string, unknown> = {}) {
  const { status, result, text } = await callTool(key, name, args);
  expect(status, text).toBe(200);
  expect(result?.isError, text).toBeFalsy();
  expect(JSON.parse(result!.content[0].text)).toEqual(result!.structuredContent);
  return result!.structuredContent as T;
}

/** Błąd narzędzia: isError + { error: { code, message } } (D44). */
async function toolError(key: string, name: string, args: Record<string, unknown> = {}) {
  const { status, result, text } = await callTool(key, name, args);
  expect(status, text).toBe(200);
  expect(result?.isError, text).toBe(true);
  return (JSON.parse(result!.content[0].text) as { error: { code: string; message: string } }).error;
}

beforeEach(async () => {
  process.env.APP_URL = APP_URL;
  await resetTestData();
  const events = (await getDb()).collection<TrainEvent>(EVENTS_COLLECTION);
  for (const event of MCP_EVENTS) await events.replaceOne({ _id: event._id }, event, { upsert: true });
  keyA = (await createTestPartner("partner-test-a")).key;
  keyB = (await createTestPartner("partner-test-b")).key;
});

afterEach(() => {
  failures.getPartnerEvents = false;
});

afterAll(async () => {
  await (
    await getDb()
  )
    .collection(EVENTS_COLLECTION)
    .deleteMany({ _id: { $in: MCP_EVENTS.map((e) => e._id) } } as never);
  await resetTestData();
});

describe("połączenie (D44, Z91)", () => {
  it.each([
    ["bez klucza", null],
    ["zły klucz", `knd_test_${"f".repeat(32)}`],
  ])("%s → 401 w formacie D35, zanim ruszy MCP", async (_label, key) => {
    const res = await mcpCall(mcpPost, key, "tools/list");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: "UNAUTHORIZED", message: "Brak albo nieprawidłowy klucz API." } });
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("GET i DELETE z kluczem → 405 (serwer bezstanowy), bez klucza → 401", async () => {
    const headers = { Authorization: `Bearer ${keyA}`, Accept: "application/json, text/event-stream" };
    for (const handler of [mcpGet, mcpDelete]) {
      expect((await handler(new Request(`${APP_URL}/api/mcp`, { method: "GET", headers }))).status).toBe(405);
      expect((await handler(new Request(`${APP_URL}/api/mcp`))).status).toBe(401);
    }
  });

  it("zepsuty JSON i nie-JSON-RPC → błąd JSON-RPC (400), nie 500", async () => {
    const headers = {
      Authorization: `Bearer ${keyA}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    };
    const broken = await mcpPost(new Request(`${APP_URL}/api/mcp`, { method: "POST", headers, body: "{zepsute" }));
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32700 } });
    const notRpc = await mcpPost(new Request(`${APP_URL}/api/mcp`, { method: "POST", headers, body: '{"foo":1}' }));
    expect(notRpc.status).toBe(400);
    expect(await notRpc.json()).toMatchObject({ error: { code: -32600 } });
  });

  it("nieznane narzędzie → błąd JSON-RPC -32602", async () => {
    const { status, error } = await callTool(keyA, "pay_for_me");
    expect(status).toBe(200);
    expect(error?.code).toBe(-32602);
  });

  it("initialize → serverInfo konduktor; nagłówki limitu w odpowiedzi", async () => {
    const res = await mcpCall(mcpPost, keyA, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });
    expect(res.status).toBe(200);
    expect((res.rpc as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("konduktor");
    expect(res.headers.get("x-ratelimit-limit")).toBe("60");
  });

  it("tools/list → dokładnie 4 narzędzia z inputSchema; reserve_seat nie jest readOnly", async () => {
    const res = await mcpCall(mcpPost, keyA, "tools/list");
    const tools = (
      res.rpc as {
        result: { tools: { name: string; inputSchema: { type: string }; annotations?: { readOnlyHint?: boolean } }[] };
      }
    ).result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["get_reservation", "get_seats", "reserve_seat", "search_events"]);
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.search_events.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_seats.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_reservation.annotations?.readOnlyHint).toBe(true);
    expect(byName.reserve_seat.annotations?.readOnlyHint).toBe(false);
  });

  // Włącz po merge'u karty A (K5): partnerRateLimit w szkielecie zawsze przepuszcza.
  it.skip("limit wspólny z REST: 30 żądań REST + 31 MCP → 61. ma 429", async () => {
    for (let i = 0; i < 30; i++) expect((await partnerCall(partnerEventsRoute, { key: keyA })).status).toBe(200);
    for (let i = 0; i < 30; i++) expect((await mcpCall(mcpPost, keyA, "tools/list")).status).toBe(200);
    const blocked = await mcpCall(mcpPost, keyA, "tools/list");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    expect(blocked.body).toMatchObject({ error: { code: "RATE_LIMITED" } });
  });
});

type SearchEvent = {
  eventId: string;
  departure: string;
  departureLocal: string;
  priceLabel: string;
  freeSeats: number;
  soldOut: boolean;
};

describe("search_events", () => {
  it("bez argumentów → po startsAt, bez odjechanych, z polami dla człowieka", async () => {
    const { events } = await okTool<{ events: SearchEvent[] }>(keyA, "search_events");
    const ids = events.map((e) => e.eventId);
    expect(ids).not.toContain(DEPARTED_EVENT._id);
    expect(ids).toEqual(expect.arrayContaining([FUTURE_EVENT._id, KRAKOW._id]));
    const departures = events.map((e) => e.departure);
    expect(departures).toEqual([...departures].sort());
    const krakow = events.find((e) => e.eventId === KRAKOW._id)!;
    expect(krakow).toMatchObject({
      trainNumber: "IC 1500",
      departureLocal: "pt., 4 czerwca 2027, 08:15",
      price: 8900,
      freeSeats: 8,
      soldOut: false,
    });
    // formatPrice wstawia twardą spację przed „zł” (Intl) — porównujemy po normalizacji.
    expect(krakow.priceLabel.replace(/\s/g, " ")).toBe("89,00 zł");
  });

  it("date → dzień odjazdu w Europe/Warsaw (22:30Z = następny dzień)", async () => {
    const june4 = await okTool<{ events: SearchEvent[] }>(keyA, "search_events", { date: "2027-06-04" });
    expect(june4.events.map((e) => e.eventId).sort()).toEqual([GDANSK._id, KRAKOW._id].sort());
    const june5 = await okTool<{ events: SearchEvent[] }>(keyA, "search_events", { date: "2027-06-05" });
    expect(june5.events.map((e) => e.eventId)).toContain(NIGHT._id);
    expect(june5.events.map((e) => e.eventId)).not.toContain(KRAKOW._id);
  });

  it("query bez wielkości liter i polskich znaków: „krakow” → IC 1500, „LODZ” → TLK 8100", async () => {
    const krakow = await okTool<{ events: SearchEvent[] }>(keyA, "search_events", {
      query: "krakow",
      date: "2027-06-04",
    });
    expect(krakow.events.map((e) => e.eventId)).toEqual([KRAKOW._id]);
    const lodz = await okTool<{ events: SearchEvent[] }>(keyA, "search_events", { query: "LODZ" });
    expect(lodz.events.map((e) => e.eventId)).toEqual([NIGHT._id]);
  });

  it("onlyAvailable pomija wyprzedany kurs; bez niego jest z soldOut i 0 wolnych", async () => {
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-1" }));
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-2" }));
    const all = await okTool<{ events: SearchEvent[] }>(keyA, "search_events");
    expect(all.events.find((e) => e.eventId === WAITLIST_EVENT._id)).toMatchObject({ soldOut: true, freeSeats: 0 });
    const available = await okTool<{ events: SearchEvent[] }>(keyA, "search_events", { onlyAvailable: true });
    expect(available.events.map((e) => e.eventId)).not.toContain(WAITLIST_EVENT._id);
    expect(available.events.map((e) => e.eventId)).toContain(FUTURE_EVENT._id);
  });

  it("złe argumenty (za długie query, nieprawdziwa data) → VALIDATION_ERROR w formacie D44", async () => {
    expect(await toolError(keyA, "search_events", { query: "x".repeat(101) })).toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(await toolError(keyA, "search_events", { date: "2027-02-30" })).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await toolError(keyA, "search_events", { date: "4 czerwca" })).toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("wyjątek w partner.ts → INTERNAL_ERROR, HTTP 200, bez szczegółów", async () => {
    failures.getPartnerEvents = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, result, text } = await callTool(keyA, "search_events");
    expect(status).toBe(200);
    expect(result?.isError).toBe(true);
    expect(JSON.parse(result!.content[0].text)).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Wystąpił nieoczekiwany błąd. Spróbuj ponownie." },
    });
    expect(text).not.toContain("boom");
    expect(text).not.toContain("at ");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

type SeatsResult = {
  eventId: string;
  soldOut: boolean;
  freeSeats: { seatId: string; wagon: number; seat: number; window: boolean; label: string }[];
  waitlistUrl?: string;
};

describe("get_seats", () => {
  it("wolne miejsca bez zajętych; okno wg isWindow; tylko numery miejsc (Z90)", async () => {
    await apiCreate(validBody({ eventId: KRAKOW._id, seatId: "1-3" }));
    const seats = await okTool<SeatsResult>(keyA, "get_seats", { eventId: KRAKOW._id });
    expect(seats.soldOut).toBe(false);
    expect(seats.waitlistUrl).toBeUndefined();
    expect(seats.freeSeats.map((s) => s.seatId)).toEqual(["1-1", "1-2", "1-4", "1-5", "1-6", "1-7", "1-8"]);
    const bySeat = Object.fromEntries(seats.freeSeats.map((s) => [s.seat, s.window]));
    expect(bySeat).toEqual({ 1: true, 2: false, 4: true, 5: true, 6: false, 7: false, 8: true });
    expect(seats.freeSeats[0]).toEqual({ seatId: "1-1", wagon: 1, seat: 1, window: true, label: "Wagon 1, miejsce 1" });
    expect(JSON.stringify(seats)).not.toMatch(/@|customerName|reservationId/);
  });

  it("wyprzedany → pusta lista i waitlistUrl z APP_URL", async () => {
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-1" }));
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-2" }));
    const seats = await okTool<SeatsResult>(keyA, "get_seats", { eventId: WAITLIST_EVENT._id });
    expect(seats).toMatchObject({
      soldOut: true,
      freeSeats: [],
      waitlistUrl: `${APP_URL}/events/${WAITLIST_EVENT._id}`,
    });
  });

  it("nieznany kurs → EVENT_NOT_FOUND; odjechany → EVENT_DEPARTED", async () => {
    expect(await toolError(keyA, "get_seats", { eventId: "nie-ma" })).toEqual({
      code: "EVENT_NOT_FOUND",
      message: "Nie ma takiego kursu.",
    });
    expect(await toolError(keyA, "get_seats", { eventId: DEPARTED_EVENT._id })).toMatchObject({
      code: "EVENT_DEPARTED",
    });
  });
});

type ReserveResult = {
  reservationId: string;
  expiresAt: string;
  expiresAtLocal: string;
  amount: number;
  priceLabel: string;
  paymentUrl: string;
  message: string;
};

describe("reserve_seat (D37, D40, Z93)", () => {
  it("rezerwacja kanałem mcp z partnerem z klucza (partnerId z argumentów ignorowany); paymentUrl", async () => {
    const body = validBody({ seatId: "2-1" });
    const res = await okTool<ReserveResult>(keyA, "reserve_seat", {
      ...body,
      partnerId: "partner-test-b",
      channel: "api",
    });
    expect(res.paymentUrl).toBe(`${APP_URL}/reservations/${res.reservationId}`);
    expect(res.amount).toBe(FUTURE_EVENT.price);
    expect(res.expiresAtLocal).toMatch(/^\d{2}:\d{2}$/);
    expect(res.message).toBe(`Przekaż użytkownikowi link do płatności — miejsce czeka do ${res.expiresAtLocal}.`);
    const doc = await (await reservationsCollection()).findOne({ _id: new ObjectId(res.reservationId) });
    expect(doc?.partner).toEqual({ id: "partner-test-a", channel: "mcp" });
  });

  it("powtórzenie z tymi samymi danymi → ta sama rezerwacja (D6)", async () => {
    const body = validBody({ seatId: "2-2" });
    const first = await okTool<ReserveResult>(keyA, "reserve_seat", body);
    const again = await okTool<ReserveResult>(keyA, "reserve_seat", body);
    expect(again.reservationId).toBe(first.reservationId);
    expect(await (await reservationsCollection()).countDocuments({ seatId: "2-2" })).toBe(1);
  });

  it("te same dane przez inny kanał (API partnera) albo innego partnera → SEAT_TAKEN (D37)", async () => {
    const body = validBody({ seatId: "2-3" });
    await okTool(keyA, "reserve_seat", body);
    expect(await toolError(keyB, "reserve_seat", body)).toEqual({
      code: "SEAT_TAKEN",
      message: "To miejsce jest już zajęte.",
    });
  });

  it("zajęte miejsce → SEAT_TAKEN; zły e-mail → VALIDATION_ERROR; za długie imię → VALIDATION_ERROR", async () => {
    await apiCreate(validBody({ seatId: "2-4" }));
    expect(await toolError(keyA, "reserve_seat", validBody({ seatId: "2-4" }))).toMatchObject({ code: "SEAT_TAKEN" });
    expect(await toolError(keyA, "reserve_seat", validBody({ seatId: "2-5", email: "nie-email" }))).toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(
      await toolError(keyA, "reserve_seat", validBody({ seatId: "2-5", customerName: "J".repeat(101) })),
    ).toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(await toolError(keyA, "reserve_seat", validBody({ seatId: "99-1" }))).toMatchObject({
      code: "INVALID_SEAT",
    });
  });

  it("wyprzedany kurs z kolejką → SEAT_TAKEN z komunikatem kolejki", async () => {
    const a = await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-1" }));
    await apiCreate(validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-2" }));
    // Zapis na listę i zwolnienie miejsca: miejsce należy do kolejki (D28).
    const { POST: joinWaitlist } = await import("@/app/api/events/[id]/waitlist/route");
    const join = await joinWaitlist(
      new Request(`${APP_URL}/api/events/x/waitlist`, {
        method: "POST",
        body: JSON.stringify({ customerName: "Ola Kolejka", email: "ola@example.com" }),
      }),
      { params: Promise.resolve({ id: WAITLIST_EVENT._id }) },
    );
    expect(join.status).toBe(201);
    await (
      await reservationsCollection()
    ).updateOne(
      { _id: new ObjectId((a.body as { reservationId: string }).reservationId) },
      { $set: { status: "expired", active: false } },
    );
    const error = await toolError(keyA, "reserve_seat", validBody({ eventId: WAITLIST_EVENT._id, seatId: "1-1" }));
    expect(error.code).toBe("SEAT_TAKEN");
  });

  it("bez APP_URL → INTERNAL_ERROR i żadnej rezerwacji", async () => {
    delete process.env.APP_URL;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await toolError(keyA, "reserve_seat", validBody({ seatId: "2-6" }))).toMatchObject({
      code: "INTERNAL_ERROR",
    });
    expect(await (await reservationsCollection()).countDocuments({ seatId: "2-6" })).toBe(0);
    spy.mockRestore();
  });

  // Włącz po merge'u karty A (K5): limit D45 dopisuje Kamil.
  it.skip("31. nieopłacona rezerwacja partnera → PARTNER_HOLD_LIMIT", async () => {
    for (let i = 1; i <= 30; i++)
      await okTool(keyA, "reserve_seat", validBody({ seatId: `${i <= 20 ? 1 : 2}-${((i - 1) % 20) + 1}` }));
    expect(await toolError(keyA, "reserve_seat", validBody({ eventId: KRAKOW._id, seatId: "1-1" }))).toMatchObject({
      code: "PARTNER_HOLD_LIMIT",
    });
  });
});

describe("get_reservation", () => {
  it("held z paymentUrl → po płatności paid z kodem, bez paymentUrl", async () => {
    const { reservationId } = await okTool<ReserveResult>(keyA, "reserve_seat", validBody({ seatId: "2-7" }));
    const held = await okTool(keyA, "get_reservation", { reservationId });
    expect(held).toMatchObject({
      reservationId,
      status: "held",
      paymentUrl: `${APP_URL}/reservations/${reservationId}`,
    });
    expect(held).not.toHaveProperty("email");
    expect(held).not.toHaveProperty("customerName");

    const code = await payReservation(reservationId);
    const paid = await okTool(keyA, "get_reservation", { reservationId });
    expect(paid).toMatchObject({ reservationId, status: "paid", code });
    expect(paid).not.toHaveProperty("paymentUrl");
  });

  it("rezerwacja innego partnera, ze strony albo zły id → RESERVATION_NOT_FOUND", async () => {
    const other = await okTool<ReserveResult>(keyB, "reserve_seat", validBody({ seatId: "2-8" }));
    const site = await apiCreate(validBody({ seatId: "2-9" }));
    for (const reservationId of [
      other.reservationId,
      (site.body as { reservationId: string }).reservationId,
      "zly-id",
    ]) {
      expect(await toolError(keyA, "get_reservation", { reservationId })).toEqual({
        code: "RESERVATION_NOT_FOUND",
        message: "Nie znaleziono rezerwacji.",
      });
    }
  });

  // Włącz po merge'u karty A (K5): w szkielecie confirm odmawia 404, Kamil dopisuje 409 ASSISTANT_RESERVATION.
  it.skip("confirm partnera na rezerwacji z MCP → 409 ASSISTANT_RESERVATION", async () => {
    const { reservationId } = await okTool<ReserveResult>(keyA, "reserve_seat", validBody({ seatId: "2-10" }));
    const res = await partnerCall(confirmRoute, { key: keyA, method: "POST", params: { id: reservationId } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "ASSISTANT_RESERVATION" } });
  });
});
