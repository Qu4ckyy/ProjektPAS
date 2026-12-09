// [E5] Szkielet Etapu V (M1): klucz, format błędów, D37 (widoczność i powtórka tylko w obrębie źródła),
// potwierdzenie, partnerSale, outbox, MCP przez route. Pełne testy kart: partner-api (A), partner-webhooks (B), mcp (C).
import { ObjectId } from "mongodb";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { GET as mcpRoute, POST as mcpPost } from "@/app/api/mcp/route";
import { GET as unknownPath } from "@/app/api/partner/v1/[...path]/route";
import { GET as eventsRoute } from "@/app/api/partner/v1/events/route";
import { GET as eventRoute } from "@/app/api/partner/v1/events/[id]/route";
import { POST as confirmRoute } from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import { GET as reservationRoute } from "@/app/api/partner/v1/reservations/[id]/route";
import { POST as reserveRoute } from "@/app/api/partner/v1/reservations/route";
import { POST as webhooksRoute } from "@/app/api/partner/v1/webhooks/route";
import { DELETE as webhookDeleteRoute } from "@/app/api/partner/v1/webhooks/[id]/route";
import { getDb, PARTNER_EVENTS_COLLECTION, WEBHOOK_DELIVERIES_COLLECTION } from "@/lib/db";
import { signPayload } from "@/lib/partnerWebhooks";
import type { PartnerEvent } from "@/lib/types";
import {
  apiCreate,
  apiGetReservation,
  createTestPartner,
  FUTURE_EVENT,
  mcpCall,
  partnerCall,
  payReservation,
  reservationsCollection,
  resetTestData,
  validBody,
} from "./helpers";

let keyA: string;
let keyB: string;

beforeEach(async () => {
  await resetTestData();
  keyA = (await createTestPartner("partner-test-a")).key;
  keyB = (await createTestPartner("partner-test-b")).key;
});

afterAll(async () => {
  await resetTestData();
});

function reserve(key: string, body: Record<string, unknown>) {
  return partnerCall(reserveRoute, {
    key,
    method: "POST",
    path: "/api/partner/v1/reservations",
    body,
  });
}

function getOwn(key: string, id: string) {
  return partnerCall(reservationRoute, { key, params: { id } });
}

describe("uwierzytelnienie i format błędów (D34, D35)", () => {
  it.each([
    ["bez nagłówka", null],
    ["zły format", "knd_test_xyz"],
    ["nieznany klucz", `knd_test_${"0".repeat(32)}`],
  ])("%s → 401 w formacie partnera z WWW-Authenticate", async (_label, key) => {
    const res = await partnerCall(eventsRoute, { key });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: {
        code: "UNAUTHORIZED",
        message: "Brak albo nieprawidłowy klucz API.",
      },
    });
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("klucz poprawny → kursy jak w publicznym API, z nagłówkami limitu", async () => {
    const res = await partnerCall(eventsRoute, { key: keyA });
    expect(res.status).toBe(200);
    expect((res.body as { _id: string }[]).some((e) => e._id === FUTURE_EVENT._id)).toBe(true);
    expect(res.headers.get("x-ratelimit-limit")).toBe("60");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("kurs z soldOut; nieznany kurs → 404 EVENT_NOT_FOUND", async () => {
    const ok = await partnerCall(eventRoute, {
      key: keyA,
      params: { id: FUTURE_EVENT._id },
    });
    expect(ok.body).toMatchObject({
      event: { _id: FUTURE_EVENT._id },
      takenSeats: [],
      soldOut: false,
    });
    const missing = await partnerCall(eventRoute, {
      key: keyA,
      params: { id: "nie-ma" },
    });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: { code: "EVENT_NOT_FOUND" } });
  });

  it("nieznana ścieżka → 404 NOT_FOUND po uwierzytelnieniu", async () => {
    expect(
      (
        await partnerCall(unknownPath, {
          key: null,
          params: { path: ["nope"] },
        })
      ).status,
    ).toBe(401);
    const res = await partnerCall(unknownPath, {
      key: keyA,
      params: { path: ["nope"] },
    });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: { code: "NOT_FOUND", message: "Nie ma takiego endpointu." },
    });
  });
});

describe("rezerwacje partnera (D37)", () => {
  it("201 → pole partner w bazie; walidacja jak w publicznym API (400 w formacie partnera)", async () => {
    const res = await reserve(keyA, validBody({ seatId: "1-1" }));
    expect(res.status).toBe(201);
    const { reservationId } = res.body as { reservationId: string };
    expect(Object.keys(res.body as object).sort()).toEqual(["expiresAt", "reservationId"]);
    const doc = await (await reservationsCollection()).findOne({ _id: new ObjectId(reservationId) });
    expect(doc?.partner).toEqual({ id: "partner-test-a", channel: "api" });

    const bad = await reserve(keyA, { eventId: FUTURE_EVENT._id });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("partnerId z body jest ignorowany (Z93)", async () => {
    const res = await reserve(keyA, validBody({ seatId: "1-2", partnerId: "partner-test-b", channel: "mcp" }));
    const doc = await (
      await reservationsCollection()
    ).findOne({
      _id: new ObjectId((res.body as { reservationId: string }).reservationId),
    });
    expect(doc?.partner).toEqual({ id: "partner-test-a", channel: "api" });
  });

  it("powtórka D6 tylko w obrębie źródła: ten sam partner → 200; inny partner i strona → 409", async () => {
    const body = validBody({ seatId: "1-3" });
    const first = await reserve(keyA, body);
    expect(first.status).toBe(201);
    const again = await reserve(keyA, body);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);

    const other = await reserve(keyB, body);
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ error: { code: "SEAT_TAKEN" } });
    const site = await apiCreate(body);
    expect(site.status).toBe(409);
    expect(site.body).toMatchObject({ error: "SEAT_TAKEN" });
  });

  it("rezerwacja ze strony nie jest powtórką dla partnera z tymi samymi danymi", async () => {
    const body = validBody({ seatId: "1-4" });
    expect((await apiCreate(body)).status).toBe(201);
    expect((await reserve(keyA, body)).status).toBe(409);
  });

  it("GET: swoja → 200 bez danych osobowych; cudza, ze strony, zły id → 404", async () => {
    const own = await reserve(keyA, validBody({ seatId: "1-5" }));
    const id = (own.body as { reservationId: string }).reservationId;
    const res = await getOwn(keyA, id);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body as object).sort()).toEqual([
      "eventId",
      "expiresAt",
      "reservationId",
      "seatId",
      "status",
    ]);
    expect(res.body).toMatchObject({ reservationId: id, status: "held" });

    const foreign = await getOwn(keyB, id);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toMatchObject({
      error: { code: "RESERVATION_NOT_FOUND" },
    });
    const site = await apiCreate(validBody({ seatId: "1-6" }));
    expect((await getOwn(keyA, (site.body as { reservationId: string }).reservationId)).status).toBe(404);
    expect((await getOwn(keyA, "zly-id")).status).toBe(404);
  });

  it("publiczne GET: partnerSale tylko dla kanału api", async () => {
    const own = await reserve(keyA, validBody({ seatId: "1-7" }));
    const pub = await apiGetReservation((own.body as { reservationId: string }).reservationId);
    expect(pub.body).toMatchObject({ partnerSale: true, status: "held" });
    const site = await apiCreate(validBody({ seatId: "1-8" }));
    expect((await apiGetReservation((site.body as { reservationId: string }).reservationId)).body).toMatchObject({
      partnerSale: false,
    });
  });
});

describe("potwierdzenie i zdarzenia (D38, D41)", () => {
  it("confirm → paid z kodem, bez punktów i maila; zdarzenie ticket.purchased w outboxie", async () => {
    const own = await reserve(keyA, validBody({ seatId: "2-1" }));
    const id = (own.body as { reservationId: string }).reservationId;
    const res = await partnerCall(confirmRoute, {
      key: keyA,
      method: "POST",
      params: { id },
    });
    expect(res.status).toBe(200);
    const { code } = res.body as { code: string };
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const doc = await (await reservationsCollection()).findOne({ _id: new ObjectId(id) });
    expect(doc).toMatchObject({
      status: "paid",
      code,
      pointsUsed: 0,
      pointsEarned: 0,
      ticketEmail: { status: "skipped" },
    });
    expect(doc?.partner?.confirmedAt).toBeInstanceOf(Date);
    expect(await getOwn(keyA, id)).toMatchObject({
      status: 200,
      body: { status: "paid", code },
    });

    const events = await (
      await getDb()
    )
      .collection<PartnerEvent>(PARTNER_EVENTS_COLLECTION)
      .find({ reservationId: id })
      .toArray();
    expect(events.map((e) => e.type)).toEqual(["ticket.purchased"]);
    const body = JSON.parse(events[0].body) as {
      data: Record<string, unknown>;
    };
    expect(body.data).toMatchObject({
      reservationId: id,
      code,
      channel: "api",
      paidWith: "partner",
    });
    expect(body.data).not.toHaveProperty("email");
    expect(body.data).not.toHaveProperty("customerName");
  });

  it("confirm cudzej rezerwacji → 404", async () => {
    const own = await reserve(keyA, validBody({ seatId: "2-2" }));
    const id = (own.body as { reservationId: string }).reservationId;
    const res = await partnerCall(confirmRoute, {
      key: keyB,
      method: "POST",
      params: { id },
    });
    expect(res.status).toBe(404);
  });

  it("webhook: rejestracja (sekret whsec_), dostawa tworzona dla zdarzenia, DELETE anuluje", async () => {
    const created = await partnerCall(webhooksRoute, {
      key: keyA,
      method: "POST",
      body: { url: "https://example.com/konduktor" },
    });
    expect(created.status).toBe(201);
    const { webhookId, secret } = created.body as {
      webhookId: string;
      secret: string;
    };
    expect(webhookId).toMatch(/^wh_[0-9a-f]{32}$/);
    expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);

    const removed = await partnerCall(webhookDeleteRoute, {
      key: keyA,
      method: "DELETE",
      params: { id: webhookId },
    });
    expect(removed.status).toBe(200);
    expect(
      (
        await partnerCall(webhookDeleteRoute, {
          key: keyB,
          method: "DELETE",
          params: { id: webhookId },
        })
      ).status,
    ).toBe(404);
    const deliveries = await (
      await getDb()
    )
      .collection(WEBHOOK_DELIVERIES_COLLECTION)
      .countDocuments({ webhookId, status: "pending" });
    expect(deliveries).toBe(0);
  });

  it("signPayload = HMAC-SHA256 hex z „timestamp.body” (fragment z /docs)", async () => {
    const { createHmac } = await import("node:crypto");
    const expected = createHmac("sha256", "whsec_abc").update('1700000000.{"a":1}').digest("hex");
    expect(signPayload("whsec_abc", 1700000000, '{"a":1}')).toBe(expected);
  });

  it("rezerwacja ze strony opłacona przez Stripe → brak zdarzeń partnera", async () => {
    const site = await apiCreate(validBody({ seatId: "2-3" }));
    const id = (site.body as { reservationId: string }).reservationId;
    await payReservation(id);
    expect(await (await getDb()).collection(PARTNER_EVENTS_COLLECTION).countDocuments({ reservationId: id })).toBe(0);
  });
});

describe("MCP (D44)", () => {
  it("bez klucza → 401 zanim ruszy MCP", async () => {
    const res = await mcpCall(mcpPost, null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: "UNAUTHORIZED" } });
  });

  it("tools/list → cztery narzędzia", async () => {
    const res = await mcpCall(mcpPost, keyA, "tools/list");
    expect(res.status).toBe(200);
    const names = ((res.rpc as { result: { tools: { name: string }[] } }).result.tools ?? []).map((t) => t.name).sort();
    expect(names).toEqual(["get_reservation", "get_seats", "reserve_seat", "search_events"]);
  });

  it("reserve_seat → kanał mcp, paymentUrl; get_reservation tylko dla tego partnera", async () => {
    const reserved = await mcpCall(mcpPost, keyA, "tools/call", {
      name: "reserve_seat",
      arguments: validBody({ seatId: "2-4" }),
    });
    const result = (
      reserved.rpc as {
        result: {
          structuredContent: { reservationId: string; paymentUrl: string };
        };
      }
    ).result;
    const { reservationId, paymentUrl } = result.structuredContent;
    expect(paymentUrl).toMatch(new RegExp(`/reservations/${reservationId}$`));
    const doc = await (await reservationsCollection()).findOne({ _id: new ObjectId(reservationId) });
    expect(doc?.partner).toEqual({ id: "partner-test-a", channel: "mcp" });
    expect((await apiGetReservation(reservationId)).body).toMatchObject({
      partnerSale: false,
    });

    const foreign = await mcpCall(mcpPost, keyB, "tools/call", {
      name: "get_reservation",
      arguments: { reservationId },
    });
    const foreignResult = (
      foreign.rpc as {
        result: { isError: boolean; content: { text: string }[] };
      }
    ).result;
    expect(foreignResult.isError).toBe(true);
    expect(JSON.parse(foreignResult.content[0].text)).toMatchObject({
      error: { code: "RESERVATION_NOT_FOUND" },
    });

    // Rezerwacji asystenta nie potwierdza partner (D38) — w szkielecie 404, karta A zmieni na 409.
    expect(
      (
        await partnerCall(confirmRoute, {
          key: keyA,
          method: "POST",
          params: { id: reservationId },
        })
      ).status,
    ).not.toBe(200);
  });

  it("GET /api/mcp bez klucza też 401", async () => {
    const res = await mcpRoute(new Request("http://localhost:3000/api/mcp"));
    expect(res.status).toBe(401);
  });
});
