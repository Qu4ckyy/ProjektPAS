// Powiadomienia dla partnerów (karta B) — CONTRACT.md §0c D41–D43, §2 partner_webhooks / partner_events /
// webhook_deliveries, §3 „Partnerzy — szczegóły”, Z82–Z89, Z94, Z95. fetch i dns.lookup zmockowane —
// żaden test nie wychodzi do internetu. Stripe zmockowany, podpisy jego webhooka prawdziwe.
import { createHmac } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { createServer, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type AddressInfo } from "node:net";
import { ObjectId, type Collection } from "mongodb";
import Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { GET as cronRoute } from "@/app/api/cron/partner-events/route";
import { DELETE as webhookDeleteRoute } from "@/app/api/partner/v1/webhooks/[id]/route";
import { POST as webhooksRoute } from "@/app/api/partner/v1/webhooks/route";
import { POST as stripeWebhookRoute } from "@/app/api/webhooks/stripe/route";
import {
  closeDb,
  getDb,
  PARTNER_EVENTS_COLLECTION,
  PARTNER_WEBHOOKS_COLLECTION,
  WEBHOOK_DELIVERIES_COLLECTION,
} from "@/lib/db";
import { applyPoints, getFreshBalance } from "@/lib/loyalty";
import { confirmPartnerReservation } from "@/lib/partner";
import {
  deliverDueWebhooks,
  MAX_DELIVERY_ATTEMPTS,
  CLOCK_BUDGET_MS,
  notifyPartner,
  partnerSweepFilter,
  RETRY_SCHEDULE_MS,
  sweepPartnerEvents,
} from "@/lib/partnerEvents";
import { disableWebhook, MAX_ACTIVE_WEBHOOKS, registerWebhook, signPayload } from "@/lib/partnerWebhooks";
import { acceptPayment } from "@/lib/payments";
import { claimPointsSpend, createReservation, finishPointsSpend, saveCheckoutSession } from "@/lib/reservations";
import { getStripe } from "@/lib/stripe";
import type { Partner, PartnerChannel, PartnerEvent, PartnerEventBody, PartnerWebhook, Reservation, WebhookDelivery } from "@/lib/types";
import {
  createTestPartner,
  FUTURE_EVENT,
  paidSession,
  partnerCall,
  reservationsCollection,
  resetTestData,
  setTtl,
  TEST_PRICE,
} from "./helpers";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn() };
});
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, request: vi.fn() };
});
vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return { ...actual, getStripe: vi.fn() };
});

const HOOK_URL = "https://hooks.partner-a.example/konduktor";
const HOOK_URL_2 = "https://backup.partner-a.example/konduktor";
const HOOK_URL_B = "https://hooks.partner-b.example/konduktor";
const STRIPE_WEBHOOK_SECRET = "whsec_unit_only_not_real";
const CRON_SECRET = "c".repeat(40);
const realStripe = new Stripe("sk_test_unit_only_not_real");
const refundsCreate = vi.fn();

/** address — adres, z którym „połączyła się” atrapa (z options.lookup albo IP z URL). */
type Sent = { url: string; headers: Headers; body: string; address: string };

let sent: Sent[] = [];
let respond: (url: string) => Promise<Response> | Response;
let dnsAnswers: Record<string, string[]>;
let partnerA: { partner: Partner; key: string };
let partnerB: { partner: Partner; key: string };
let consoleError: MockInstance<typeof console.error>;
let seatCounter = 0;
let stripeEventSeq = 0;

/**
 * Atrapa https.request zamiast sieci, zachowuje się jak Node: nazwę hosta rozwiązuje options.lookup (Node woła
 * go z all: true i łączy się z adresem z wyniku), dopiero potem „wysyłka” i odpowiedź z respond().
 * Błąd lookup albo odrzucone respond → 'error' na żądaniu, jak przy prawdziwym połączeniu.
 */
function fakeHttpsRequest(url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void): ClientRequest {
  const req = new EventEmitter() as ClientRequest;
  req.end = ((body: string) => {
    void (async () => {
      try {
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const address = isIP(host)
          ? host
          : await new Promise<string>((resolve, reject) =>
              options.lookup!(host, { all: true }, (err, found) => (err ? reject(err) : resolve((found as LookupAddress[])[0].address))),
            );
        sent.push({ url: url.href, headers: new Headers(options.headers as Record<string, string>), body: String(body), address });
        const response = await respond(url.href);
        const res = Object.assign(new EventEmitter(), { statusCode: response.status, destroy: () => res }) as unknown as IncomingMessage;
        onResponse(res);
      } catch (err) {
        req.emit("error", err);
      }
    })();
    return req;
  }) as ClientRequest["end"];
  return req;
}

/** Tak Node zgłasza przerwanie przez AbortSignal.timeout. */
function abortError(): Error {
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
}

function connectionRefused(): Error {
  return Object.assign(new Error("connect ECONNREFUSED 93.184.216.34:443"), { code: "ECONNREFUSED" });
}

// --- pomocnicze ---

async function collection<T extends { _id: unknown }>(name: string): Promise<Collection<T>> {
  return (await getDb()).collection<T>(name);
}

async function register(key: string, url: string) {
  return partnerCall(webhooksRoute, { key, method: "POST", body: { url } });
}

/** Zarejestrowany webhook partnera A: id i sekret. */
async function hook(url = HOOK_URL, key = partnerA.key): Promise<{ webhookId: string; secret: string }> {
  const res = await register(key, url);
  expect(res.status, res.text).toBe(201);
  return res.body as { webhookId: string; secret: string };
}

function nextSeat(): string {
  seatCounter = (seatCounter % 40) + 1;
  return `${seatCounter <= 20 ? 1 : 2}-${((seatCounter - 1) % 20) + 1}`;
}

async function partnerReservation(channel: PartnerChannel, partnerId = partnerA.partner._id): Promise<string> {
  const result = await createReservation(
    { eventId: FUTURE_EVENT._id, seatId: nextSeat(), customerName: "Klient Partnera", email: "klient@example.com" },
    { partnerId, channel },
  );
  if (!result.ok) throw new Error(`rezerwacja: ${result.error}`);
  return result.reservationId;
}

async function reservation(id: string): Promise<Reservation | null> {
  return (await reservationsCollection()).findOne({ _id: new ObjectId(id) });
}

async function setExpiresAt(id: string, msFromNow: number): Promise<void> {
  await (await reservationsCollection()).updateOne({ _id: new ObjectId(id) }, { $set: { expiresAt: new Date(Date.now() + msFromNow) } });
}

async function eventsOf(reservationId: string): Promise<PartnerEvent[]> {
  return (await collection<PartnerEvent>(PARTNER_EVENTS_COLLECTION)).find({ reservationId }).toArray();
}

async function deliveriesOf(eventId: string): Promise<WebhookDelivery[]> {
  return (await collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION)).find({ eventId }).toArray();
}

async function confirm(id: string) {
  return confirmPartnerReservation(partnerA.partner, id);
}

function bodyOf(s: Sent): PartnerEventBody {
  return JSON.parse(s.body) as PartnerEventBody;
}

async function postStripeEvent(session: Stripe.Checkout.Session): Promise<void> {
  const payload = JSON.stringify({
    id: `evt_pw_${Date.now()}_${++stripeEventSeq}`,
    object: "event",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: { object: session },
  });
  const signature = realStripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WEBHOOK_SECRET });
  const res = await stripeWebhookRoute(
    new Request("http://localhost:3000/api/webhooks/stripe", { method: "POST", body: payload, headers: { "stripe-signature": signature } }),
  );
  expect(res.status).toBe(200);
}

async function apiCron(authorization?: string) {
  const res = await cronRoute(new Request("http://localhost:3000/api/cron/partner-events", { headers: authorization ? { authorization } : undefined }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  await resetTestData();
  setTtl(120);
  partnerA = await createTestPartner("partner-a", "Partner A");
  partnerB = await createTestPartner("partner-b", "Partner B");
  sent = [];
  respond = () => new Response("ok", { status: 200 });
  dnsAnswers = {};
  vi.mocked(httpsRequest).mockReset().mockImplementation(fakeHttpsRequest as unknown as typeof httpsRequest);
  // Wysyłka idzie przez node:https; fetch nikt tu nie woła — gdyby zawołał, test ma to pokazać, a nie wyjść do sieci.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch w testach webhooków jest wyłączony")));
  vi.mocked(lookup).mockReset().mockImplementation((async (host: string) =>
    (dnsAnswers[host] ?? ["93.184.216.34"]).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))) as unknown as typeof lookup);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", STRIPE_WEBHOOK_SECRET);
  vi.stubEnv("PARTNER_WEBHOOK_ALLOW_LOCAL", "");
  vi.stubEnv("VERCEL_ENV", "");
  refundsCreate.mockReset().mockImplementation(async (params: { payment_intent: string }) => ({ id: `re_${params.payment_intent}` }));
  vi.mocked(getStripe).mockReset().mockReturnValue({
    webhooks: realStripe.webhooks,
    refunds: { create: refundsCreate },
    checkout: { sessions: { retrieve: vi.fn().mockRejectedValue(new Error("bez synchronizacji")) } },
  } as unknown as Stripe);
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  setTtl(undefined);
  await closeDb();
});

// --- Rejestracja (D43) ---

describe("POST /api/partner/v1/webhooks (D43)", () => {
  it("201 { webhookId, secret } — formaty z D43, sekret zapisany tylko u nas", async () => {
    const res = await register(partnerA.key, HOOK_URL);
    expect(res.status).toBe(201);
    expect(Object.keys(res.body as object).sort()).toEqual(["secret", "webhookId"]);
    const { webhookId, secret } = res.body as { webhookId: string; secret: string };
    expect(webhookId).toMatch(/^wh_[0-9a-f]{32}$/);
    expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await (await collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION)).findOne({ _id: webhookId })).toMatchObject({
      partnerId: "partner-a",
      url: HOOK_URL,
      secret,
      active: true,
    });
  });

  it.each([
    "https://localhost/hook",
    "https://LOCALHOST./hook",
    "https://app.localhost/hook",
    "https://127.0.0.1/hook",
    "https://127.1/hook",
    "https://0x7f000001/hook",
    "https://2130706433/hook",
    "https://0177.0.0.1/hook",
    "https://[::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/hook",
    "https://172.16.0.1/hook",
    "https://192.168.1.10/hook",
    "https://100.64.0.1/hook",
    "https://0.0.0.0/hook",
    "https://[fd00::1]/hook",
    "https://[fe80::1]/hook",
    "https://db.internal/hook",
    "https://printer.local/hook",
    "https://intranet/hook",
    "http://hooks.partner-a.example/hook",
    "ftp://hooks.partner-a.example/hook",
    "https://user:pass@hooks.partner-a.example/hook",
    "https://hooks.partner-a.example:8080/hook",
    `https://hooks.partner-a.example/${"a".repeat(3000)}`,
    "nie-url",
    "",
  ])("zakazany adres %s → 400 VALIDATION_ERROR", async (url) => {
    const res = await register(partnerA.key, url);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: "VALIDATION_ERROR", message: expect.any(String) } });
    expect(await (await collection(PARTNER_WEBHOOKS_COLLECTION)).countDocuments()).toBe(0);
  });

  it.each([
    ["brak url", {}],
    ["url jako liczba", { url: 42 }],
    ["url jako obiekt", { url: { $ne: null } }],
    ["tablica", [HOOK_URL]],
    ["nie-JSON", "nie-json"],
    ["body ponad 10 kB", { url: HOOK_URL, pad: "x".repeat(11 * 1024) }],
  ])("%s → 400 VALIDATION_ERROR", async (_name, body) => {
    const res = await partnerCall(webhooksRoute, { key: partnerA.key, method: "POST", body });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("port 443 jest domyślny → przyjęty", async () => {
    expect((await register(partnerA.key, "https://hooks.partner-a.example:443/x")).status).toBe(201);
  });

  it(`${MAX_ACTIVE_WEBHOOKS + 1}. aktywny → 409 WEBHOOK_LIMIT; wyłączony zwalnia miejsce`, async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_ACTIVE_WEBHOOKS; i++) ids.push((await hook(`${HOOK_URL}/${i}`)).webhookId);
    const sixth = await register(partnerA.key, `${HOOK_URL}/6`);
    expect(sixth.status).toBe(409);
    expect(sixth.body).toEqual({ error: { code: "WEBHOOK_LIMIT", message: "Masz już 5 aktywnych webhooków." } });

    await partnerCall(webhookDeleteRoute, { key: partnerA.key, method: "DELETE", params: { id: ids[0] } });
    expect((await register(partnerA.key, `${HOOK_URL}/7`)).status).toBe(201);
    // Limit jest na partnera.
    expect((await register(partnerB.key, HOOK_URL_B)).status).toBe(201);
  });

  it("8 równoległych rejestracji → dokładnie 5 aktywnych, reszta 409 (wyścig zabezpieczony)", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => register(partnerA.key, `${HOOK_URL}/${i}`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await (await collection(PARTNER_WEBHOOKS_COLLECTION)).countDocuments({ partnerId: "partner-a", active: true })).toBe(5);
  });

  it("Z95: 5 rund po 12 równoległych rejestracji, między rundami DELETE dwóch → zawsze dokładnie 5 aktywnych, każdy w innym slocie", async () => {
    const webhooks = await collection<PartnerWebhook & { slot?: number }>(PARTNER_WEBHOOKS_COLLECTION);
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) => registerWebhook("partner-a", { url: `${HOOK_URL}/${round}-${i}` })),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(round === 0 ? 5 : 2);
      expect(results.filter((r) => !r.ok && r.code === "WEBHOOK_LIMIT")).toHaveLength(round === 0 ? 7 : 10);
      const active = await webhooks.find({ partnerId: "partner-a", active: true }).toArray();
      expect(active).toHaveLength(MAX_ACTIVE_WEBHOOKS);
      expect(new Set(active.map((w) => w.slot))).toEqual(new Set([0, 1, 2, 3, 4]));
      for (const w of active.slice(0, 2)) expect(await disableWebhook("partner-a", w._id)).toBe(true);
    }
    // Indeks pilnuje limitu niezależnie od kodu: drugi aktywny w zajętym slocie → E11000.
    const taken = (await webhooks.findOne({ partnerId: "partner-a", active: true }))!;
    await expect(webhooks.insertOne({ ...taken, _id: `wh_${"0".repeat(32)}` })).rejects.toMatchObject({ code: 11000 });
  });

  it("webhooki sprzed slotów (bez pola slot) też zajmują miejsce w limicie", async () => {
    const webhooks = await collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION);
    for (const n of [1, 2]) {
      await webhooks.insertOne({
        _id: `wh_${String(n).repeat(32)}`,
        partnerId: "partner-a",
        url: `${HOOK_URL}/stary-${n}`,
        secret: `whsec_${"0".repeat(64)}`,
        active: true,
        createdAt: new Date(),
      });
    }
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => registerWebhook("partner-a", { url: `${HOOK_URL}/${i}` })));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(await webhooks.countDocuments({ partnerId: "partner-a", active: true })).toBe(MAX_ACTIVE_WEBHOOKS);
  });

  it("bez klucza → 401 w formacie D35", async () => {
    const res = await partnerCall(webhooksRoute, { key: null, method: "POST", body: { url: HOOK_URL } });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: "UNAUTHORIZED" } });
  });

  it("PARTNER_WEBHOOK_ALLOW_LOCAL dopuszcza http://localhost tylko bez VERCEL_ENV", async () => {
    expect((await register(partnerA.key, "http://localhost:4000/hook")).status).toBe(400);
    vi.stubEnv("PARTNER_WEBHOOK_ALLOW_LOCAL", "1");
    expect((await register(partnerA.key, "http://localhost:4000/hook")).status).toBe(201);
    expect((await register(partnerA.key, "http://127.0.0.1:4000/hook")).status).toBe(201);
    expect((await register(partnerA.key, "http://10.0.0.1:4000/hook")).status).toBe(400);
    vi.stubEnv("VERCEL_ENV", "preview");
    expect((await register(partnerA.key, "http://localhost:4000/hook")).status).toBe(400);
  });
});

describe("DELETE /api/partner/v1/webhooks/:id (D43, Z88)", () => {
  it("200, powtórka 200, cudzy i zły id → 404 WEBHOOK_NOT_FOUND", async () => {
    const { webhookId } = await hook();
    const call = (key: string, id: string) => partnerCall(webhookDeleteRoute, { key, method: "DELETE", params: { id } });

    const first = await call(partnerA.key, webhookId);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ webhookId, active: false });
    expect((await call(partnerA.key, webhookId)).status).toBe(200);
    for (const res of [await call(partnerB.key, webhookId), await call(partnerA.key, "wh_123"), await call(partnerA.key, `wh_${"f".repeat(32)}`)]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: "WEBHOOK_NOT_FOUND", message: "Nie znaleziono webhooka." } });
    }
    expect(await (await collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION)).findOne({ _id: webhookId })).toMatchObject({
      active: false,
      disabledAt: expect.any(Date),
    });
  });

  it("po DELETE czekające dostawy są anulowane i nic już nie wychodzi; nowe zdarzenia go pomijają", async () => {
    respond = () => new Response("down", { status: 503 });
    const { webhookId } = await hook();
    const id = await partnerReservation("api");
    await confirm(id);
    const [event] = await eventsOf(id);
    expect((await deliveriesOf(event._id))[0]).toMatchObject({ status: "pending", attempts: 1 });

    await partnerCall(webhookDeleteRoute, { key: partnerA.key, method: "DELETE", params: { id: webhookId } });
    expect((await deliveriesOf(event._id))[0]).toMatchObject({ status: "cancelled" });

    sent = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await deliverDueWebhooks()).toEqual({ delivered: 0, failed: 0 });
    const other = await partnerReservation("api");
    await confirm(other);
    expect(sent).toHaveLength(0);
    expect(await deliveriesOf((await eventsOf(other))[0]._id)).toHaveLength(0);
  });
});

// --- Podpis (D42, Z87) ---

describe("signPayload (D42)", () => {
  it("zgodny z fragmentem z §3 (createHmac wprost) i ze stałym wektorem", () => {
    const secret = `whsec_${"a".repeat(64)}`;
    const body = JSON.stringify({ id: "evt_00000000000000000000000000000000", type: "ticket.purchased" });
    const fromDocs = createHmac("sha256", secret).update(`1765000000.${body}`).digest("hex");
    expect(signPayload(secret, 1765000000, body)).toBe(fromDocs);
    expect(signPayload(secret, "1765000000", body)).toBe("616ce01d48ea9d9392633acbaceac24f06386db371d4b7e3804d1e18179b5694");
  });
});

// --- Zdarzenia (D41) ---

describe("ticket.purchased", () => {
  it("potwierdzenie partnera → zdarzenie do obu aktywnych webhooków A, do żadnego B; nagłówki D42, bez e-maila", async () => {
    const first = await hook(HOOK_URL);
    const second = await hook(HOOK_URL_2);
    await hook(HOOK_URL_B, partnerB.key);
    const id = await partnerReservation("api");

    const result = await confirm(id);
    expect(result.ok).toBe(true);

    expect(sent.map((s) => s.url).sort()).toEqual([HOOK_URL_2, HOOK_URL].sort());
    const doc = (await reservation(id))!;
    for (const s of sent) {
      const secret = s.url === HOOK_URL ? first.secret : second.secret;
      const body = bodyOf(s);
      expect(body).toEqual({
        id: expect.stringMatching(/^evt_[0-9a-f]{32}$/),
        type: "ticket.purchased",
        createdAt: expect.any(String),
        data: {
          reservationId: id,
          eventId: FUTURE_EVENT._id,
          seatId: doc.seatId,
          code: doc.code,
          amount: TEST_PRICE,
          paidAt: doc.paidAt!.toISOString(),
          channel: "api",
          paidWith: "partner",
        },
      });
      expect(s.body).not.toMatch(/klient@example\.com|Klient Partnera/);
      const ts = s.headers.get("x-timestamp")!;
      expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(5);
      expect(s.headers.get("x-signature")).toBe(signPayload(secret, ts, s.body));
      expect(s.headers.get("content-type")).toBe("application/json");
      expect(s.headers.get("x-event-id")).toBe(body.id);
      expect(s.headers.get("x-event-type")).toBe("ticket.purchased");
      expect(s.headers.get("user-agent")).toBe("Konduktor-Webhooks/1.0");
    }
    const [event] = await eventsOf(id);
    expect(event.body).toBe(sent[0].body); // body bajt w bajt z bazy
    expect((await deliveriesOf(event._id)).map((d) => d.status)).toEqual(["delivered", "delivered"]);
    expect((await reservation(id))?.partner?.events?.purchased).toBeInstanceOf(Date);
  });

  it("rezerwacja z MCP opłacona przez użytkownika (Stripe) → paidWith customer", async () => {
    await hook();
    const id = await partnerReservation("mcp");
    expect(await acceptPayment(paidSession(id), Date.now())).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0])).toMatchObject({ type: "ticket.purchased", data: { channel: "mcp", paidWith: "customer" } });
  });

  it("zwykła rezerwacja ze strony → brak zdarzeń", async () => {
    await hook();
    const result = await createReservation({ eventId: FUTURE_EVENT._id, seatId: "1-1", customerName: "Anna", email: "anna@example.com" });
    if (!result.ok) throw new Error("rezerwacja");
    await acceptPayment(paidSession(result.reservationId), Date.now());
    await notifyPartner(result.reservationId);
    expect(sent).toHaveLength(0);
    expect(await (await collection(PARTNER_EVENTS_COLLECTION)).countDocuments()).toBe(0);
  });
});

describe("reservation.expired (D41)", () => {
  it("api: po expiresAt → zegar zamyka rezerwację (expired, active false) i wysyła zdarzenie", async () => {
    await hook();
    const id = await partnerReservation("api");
    await sweepPartnerEvents();
    await notifyPartner(id);
    expect(await reservation(id)).toMatchObject({ status: "held", active: true });
    expect(sent).toHaveLength(0);

    await setExpiresAt(id, -1_000);
    expect(await sweepPartnerEvents()).toBe(1);
    expect(await reservation(id)).toMatchObject({ status: "expired", active: false });
    expect(sent).toHaveLength(1);
    const doc = (await reservation(id))!;
    expect(bodyOf(sent[0])).toEqual({
      id: expect.stringMatching(/^evt_/),
      type: "reservation.expired",
      createdAt: expect.any(String),
      data: { reservationId: id, eventId: FUTURE_EVENT._id, seatId: doc.seatId, expiresAt: doc.expiresAt.toISOString(), channel: "api" },
    });
    // Potwierdzenie po zamknięciu → 410, bez ticket.purchased.
    expect(await confirm(id)).toMatchObject({ ok: false, code: "RESERVATION_EXPIRED" });
    expect(await eventsOf(id)).toHaveLength(1);
  });

  it("mcp: 30 s po expiresAt jeszcze nic, 61 s → expired", async () => {
    await hook();
    const id = await partnerReservation("mcp");
    await setExpiresAt(id, -30_000);
    expect(await sweepPartnerEvents()).toBe(0);
    await notifyPartner(id);
    expect(await reservation(id)).toMatchObject({ status: "held", active: true });
    expect(sent).toHaveLength(0);

    await setExpiresAt(id, -61_000);
    expect(await sweepPartnerEvents()).toBe(1);
    expect(await reservation(id)).toMatchObject({ status: "expired", active: false });
    expect(bodyOf(sent[0])).toMatchObject({ type: "reservation.expired", data: { channel: "mcp" } });
  });

  it("Z82: spóźniona płatność Stripe po zamknięciu → zwrot pieniędzy, brak ticket.purchased", async () => {
    await hook();
    const id = await partnerReservation("mcp");
    await saveCheckoutSession(id, { sessionId: `cs_test_${id}`, url: "https://checkout.stripe.com/x", pointsUsed: 0, cardAmount: TEST_PRICE });
    await setExpiresAt(id, -61_000);
    await sweepPartnerEvents();

    await postStripeEvent(paidSession(id));
    expect(refundsCreate).toHaveBeenCalledTimes(1);
    expect(await reservation(id)).toMatchObject({ status: "expired", code: null });
    expect((await eventsOf(id)).map((e) => e.type)).toEqual(["reservation.expired"]);
  });

  it("Z71/D17: rezerwacja z MCP z pobranymi punktami wygasa → punkty wracają raz", async () => {
    const id = await partnerReservation("mcp");
    await claimPointsSpend(id, 500);
    expect(await applyPoints("klient@example.com", -500, `spend-${id}`, { waitForApproval: true })).toBe("done");
    await finishPointsSpend(id, "done");
    expect(await getFreshBalance("klient@example.com")).toBe(500);

    await setExpiresAt(id, -61_000);
    await notifyPartner(id);
    await notifyPartner(id);
    await sweepPartnerEvents();
    expect(await getFreshBalance("klient@example.com")).toBe(1000);
    expect(await reservation(id)).toMatchObject({ status: "expired", active: false, loyalty: { refund: { status: "done", points: 500 } } });
    expect((await eventsOf(id)).map((e) => e.type)).toEqual(["reservation.expired"]);
  });
});

// --- Wyścigi (Z82, Z84) ---

describe("wyścigi", () => {
  it("Z82: potwierdzenie i notifyPartner/sweep naraz tuż przy expiresAt (10×) → zawsze dokładnie jedno zdarzenie, zgodne ze stanem", async () => {
    await hook();
    for (let round = 0; round < 10; round++) {
      const id = await partnerReservation("api");
      await setExpiresAt(id, 15);
      await Promise.all([confirm(id), notifyPartner(id), sweepPartnerEvents(), notifyPartner(id)]);
      // Po czasie zegar domyka to, co jeszcze otwarte.
      await new Promise((resolve) => setTimeout(resolve, 30));
      await sweepPartnerEvents();

      const events = await eventsOf(id);
      const doc = (await reservation(id))!;
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe(doc.status === "paid" ? "ticket.purchased" : "reservation.expired");
      if (doc.status !== "paid") expect(doc).toMatchObject({ status: "expired", active: false });
    }
  });

  it("Z84: 10 równoległych notifyPartner → jedno zdarzenie, jedna dostawa na webhook, jedna wysyłka", async () => {
    await hook(HOOK_URL);
    await hook(HOOK_URL_2);
    const id = await partnerReservation("api");
    await (await reservationsCollection()).updateOne(
      { _id: new ObjectId(id) },
      { $set: { status: "paid", code: "ABCD-EFGH", paidAt: new Date(), "partner.confirmedAt": new Date() } },
    );

    await Promise.all(Array.from({ length: 10 }, () => notifyPartner(id)));
    const events = await eventsOf(id);
    expect(events).toHaveLength(1);
    expect(await deliveriesOf(events[0]._id)).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });
});

// --- Padnięcie w połowie (Z83) ---

describe("Z83: zegar dokańcza przerwane przebiegi", () => {
  it("zdarzenie bez dostaw i bez flagi (padło po insert) → sweep tworzy dostawy i wysyła, bez drugiego zdarzenia", async () => {
    await hook();
    const id = await partnerReservation("api");
    await (await reservationsCollection()).updateOne(
      { _id: new ObjectId(id) },
      { $set: { status: "paid", code: "ABCD-EFGH", paidAt: new Date(), "partner.confirmedAt": new Date() } },
    );
    const body = JSON.stringify({ id: "evt_" + "1".repeat(32), type: "ticket.purchased", createdAt: new Date().toISOString(), data: { reservationId: id } });
    await (await collection<PartnerEvent>(PARTNER_EVENTS_COLLECTION)).insertOne({
      _id: "evt_" + "1".repeat(32),
      partnerId: "partner-a",
      reservationId: id,
      type: "ticket.purchased",
      createdAt: new Date(),
      body,
    });

    expect(await sweepPartnerEvents()).toBe(0); // zdarzenie już było — tylko dokończone
    expect(await eventsOf(id)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toBe(body);
    expect((await reservation(id))?.partner?.events?.purchased).toBeInstanceOf(Date);
  });

  it("dostawa porzucona w sending (wygasły lockUntil) → zegar wysyła ją jeszcze raz", async () => {
    respond = () => new Response("down", { status: 500 });
    await hook();
    const id = await partnerReservation("api");
    await confirm(id);
    const [event] = await eventsOf(id);
    await (await collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION)).updateOne(
      { eventId: event._id },
      { $set: { status: "sending", lockUntil: new Date(Date.now() - 1_000) } },
    );
    respond = () => new Response(null, { status: 204 });
    expect(await deliverDueWebhooks()).toEqual({ delivered: 1, failed: 0 });
    expect((await deliveriesOf(event._id))[0]).toMatchObject({ status: "delivered", attempts: 2, lastStatus: 204 });
  });

  it("dostawa w sending ze świeżą blokadą (trwa wysyłka) → zegar jej nie rusza", async () => {
    await hook();
    const id = await partnerReservation("api");
    await confirm(id);
    const [event] = await eventsOf(id);
    await (await collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION)).updateOne(
      { eventId: event._id },
      { $set: { status: "sending", lockUntil: new Date(Date.now() + 20_000) } },
    );
    sent = [];
    expect(await deliverDueWebhooks()).toEqual({ delivered: 0, failed: 0 });
    expect(sent).toHaveLength(0);
  });
});

// --- Dostawa (D42, Z85, Z86) ---

describe("dostawa i ponowienia (D42)", () => {
  it.each<[string, () => Promise<Response> | Response, Partial<WebhookDelivery>, boolean]>([
    ["500", () => new Response("err", { status: 500 }), { lastStatus: 500, lastError: "http_500" }, true],
    ["404", () => new Response("nope", { status: 404 }), { lastStatus: 404, lastError: "http_404" }, true],
    ["302 (bez podążania)", () => new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } }), { lastStatus: 302, lastError: "redirect" }, true],
    ["timeout", () => Promise.reject(abortError()), { lastError: "timeout" }, true],
    ["błąd sieci", () => Promise.reject(connectionRefused()), { lastError: "network_error" }, true],
  ])("%s → pending, następna próba za 1 min", async (_name, response, expected, called) => {
    respond = response;
    await hook();
    const id = await partnerReservation("api");
    const before = Date.now();
    await confirm(id);
    const [delivery] = await deliveriesOf((await eventsOf(id))[0]._id);
    expect(delivery).toMatchObject({ status: "pending", attempts: 1, ...expected });
    expect(delivery.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(RETRY_SCHEDULE_MS[0]);
    expect(delivery.nextAttemptAt.getTime() - Date.now()).toBeLessThanOrEqual(RETRY_SCHEDULE_MS[0]);
    expect(sent.length > 0).toBe(called);
    // Za przekierowaniem nie idziemy — jedna wysyłka, tylko na adres partnera.
    expect(sent.every((s) => s.url === HOOK_URL)).toBe(true);
  });

  it("Z86: DNS hosta wskazuje sieć prywatną (rebinding) → bez wysyłki, pending z blocked_address", async () => {
    await hook();
    dnsAnswers["hooks.partner-a.example"] = ["93.184.216.34", "10.0.0.1"];
    const id = await partnerReservation("api");
    await confirm(id);
    expect(sent).toHaveLength(0);
    expect((await deliveriesOf((await eventsOf(id))[0]._id))[0]).toMatchObject({ status: "pending", lastError: "blocked_address" });
    expect(vi.mocked(lookup)).toHaveBeenCalledWith("hooks.partner-a.example", expect.objectContaining({ all: true }));
  });

  it("B2: DNS zmienia odpowiedź (rebinding) → jedno zapytanie na próbę i połączenie z adresem, który sprawdziliśmy", async () => {
    await hook();
    const answers = ["93.184.216.34", "169.254.169.254"];
    vi.mocked(lookup).mockImplementation((async () => {
      const address = answers.shift() ?? "169.254.169.254";
      return [{ address, family: 4 }];
    }) as unknown as typeof lookup);
    const id = await partnerReservation("api");
    await confirm(id);
    expect(vi.mocked(lookup)).toHaveBeenCalledTimes(1);
    expect(sent.map((s) => s.address)).toEqual(["93.184.216.34"]);
  });

  it("B2 na prawdziwym node:https: DNS wskazuje sieć prywatną → Node pyta nasz lookup i nie łączy się; błąd DNS → dns_error", async () => {
    const actualHttps = await vi.importActual<typeof import("node:https")>("node:https");
    vi.mocked(httpsRequest).mockImplementation(actualHttps.request);
    await hook();
    // Prawdziwy stos Node: gdyby rozwiązywał nazwę sam, wymyślona domena dałaby ENOTFOUND (network_error).
    dnsAnswers["hooks.partner-a.example"] = ["169.254.169.254"];
    const blocked = await partnerReservation("api");
    await confirm(blocked);
    expect((await deliveriesOf((await eventsOf(blocked))[0]._id))[0]).toMatchObject({ status: "pending", lastError: "blocked_address" });
    expect(vi.mocked(lookup)).toHaveBeenCalledWith("hooks.partner-a.example", expect.objectContaining({ all: true }));

    vi.mocked(lookup).mockRejectedValue(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    const unknown = await partnerReservation("api");
    await confirm(unknown);
    expect((await deliveriesOf((await eventsOf(unknown))[0]._id))[0]).toMatchObject({ status: "pending", lastError: "dns_error" });
  });

  it("prawdziwy node:http do lokalnego serwera (PARTNER_WEBHOOK_ALLOW_LOCAL): połączenie przez nasz lookup, body bajt w bajt, 302 bez podążania", async () => {
    vi.stubEnv("PARTNER_WEBHOOK_ALLOW_LOCAL", "1");
    dnsAnswers.localhost = ["127.0.0.1"];
    const received: { method?: string; path?: string; headers: IncomingHttpHeaders; body: string }[] = [];
    let status = 200;
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk));
      req.on("end", () => {
        received.push({ method: req.method, path: req.url, headers: req.headers, body });
        res.writeHead(status, status === 302 ? { Location: `${req.url}/dalej` } : {});
        res.end("treść odpowiedzi, której nie czytamy");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const { secret } = await hook(`http://localhost:${port}/konduktor`);
      const id = await partnerReservation("api");
      await confirm(id);

      const [event] = await eventsOf(id);
      expect(received).toHaveLength(1);
      const [first] = received;
      expect(first).toMatchObject({ method: "POST", path: "/konduktor", body: event.body });
      expect(first.headers).toMatchObject({
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(event.body)),
        "x-event-id": event._id,
        "x-event-type": "ticket.purchased",
        "user-agent": "Konduktor-Webhooks/1.0",
      });
      expect(first.headers["x-signature"]).toBe(signPayload(secret, String(first.headers["x-timestamp"]), first.body));
      expect(vi.mocked(lookup)).toHaveBeenCalledWith("localhost", expect.objectContaining({ all: true }));
      expect((await deliveriesOf(event._id))[0]).toMatchObject({ status: "delivered", lastStatus: 200 });

      status = 302;
      const redirected = await partnerReservation("api");
      await confirm(redirected);
      expect(received).toHaveLength(2); // za Location nie poszliśmy
      expect((await deliveriesOf((await eventsOf(redirected))[0]._id))[0]).toMatchObject({
        status: "pending",
        lastStatus: 302,
        lastError: "redirect",
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("prawdziwy node:http: partner przyjmuje połączenie i milczy → po 5 s timeout, pending", { timeout: 20_000 }, async () => {
    vi.stubEnv("PARTNER_WEBHOOK_ALLOW_LOCAL", "1");
    dnsAnswers.localhost = ["127.0.0.1"];
    const server = createServer(() => {}); // nigdy nie odpowiada
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      await hook(`http://localhost:${port}/konduktor`);
      const id = await partnerReservation("api");
      const started = Date.now();
      await confirm(id);
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(Date.now() - started).toBeLessThan(9_000);
      expect((await deliveriesOf((await eventsOf(id))[0]._id))[0]).toMatchObject({ status: "pending", lastError: "timeout" });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("harmonogram 1 min → 12 h, po 8 próbach failed; X-Timestamp nowy przy każdej próbie, body te same", async () => {
    respond = () => new Response("err", { status: 503 });
    const { secret } = await hook();
    const id = await partnerReservation("api");
    vi.useFakeTimers({ toFake: ["Date"] });
    let now = Date.now();
    vi.setSystemTime(now);
    await confirm(id);
    const [event] = await eventsOf(id);

    const gaps: number[] = [];
    for (let attempt = 2; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      const [before] = await deliveriesOf(event._id);
      gaps.push(before.nextAttemptAt.getTime() - now);
      // Tuż przed terminem nic nie wychodzi.
      vi.setSystemTime(before.nextAttemptAt.getTime() - 1_000);
      expect(await deliverDueWebhooks()).toEqual({ delivered: 0, failed: 0 });
      now = before.nextAttemptAt.getTime();
      vi.setSystemTime(now);
      expect(await deliverDueWebhooks()).toEqual({ delivered: 0, failed: 1 });
    }
    expect(gaps).toEqual(RETRY_SCHEDULE_MS);
    const [final] = await deliveriesOf(event._id);
    expect(final).toMatchObject({ status: "failed", attempts: 8, lastStatus: 503 });

    vi.setSystemTime(now + 48 * 3_600_000);
    expect(await deliverDueWebhooks()).toEqual({ delivered: 0, failed: 0 });
    expect(sent).toHaveLength(8);
    expect(new Set(sent.map((s) => s.body)).size).toBe(1);
    expect(new Set(sent.map((s) => s.headers.get("x-timestamp"))).size).toBe(8);
    for (const s of sent) expect(s.headers.get("x-signature")).toBe(signPayload(secret, s.headers.get("x-timestamp")!, s.body));
  });

  it("2xx → delivered i żadnej kolejnej próby", async () => {
    respond = () => new Response(null, { status: 202 });
    await hook();
    const id = await partnerReservation("api");
    await confirm(id);
    const [delivery] = await deliveriesOf((await eventsOf(id))[0]._id);
    expect(delivery).toMatchObject({ status: "delivered", attempts: 1, lastStatus: 202, deliveredAt: expect.any(Date) });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 24 * 3_600_000);
    expect(await deliverDueWebhooks()).toEqual({ delivered: 0, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("Z85: partner leży — rezerwacja i potwierdzenie działają, błąd tylko w dostawie", async () => {
    respond = () => Promise.reject(connectionRefused());
    await hook();
    const id = await partnerReservation("api");
    expect(await confirm(id)).toMatchObject({ ok: true });
    expect(await reservation(id)).toMatchObject({ status: "paid" });
  });

  it("lastError nie zawiera treści odpowiedzi partnera (Z89)", async () => {
    respond = () => new Response("SEKRET-PARTNERA w treści błędu", { status: 500 });
    await hook();
    const id = await partnerReservation("api");
    await confirm(id);
    const [delivery] = await deliveriesOf((await eventsOf(id))[0]._id);
    expect(JSON.stringify(delivery)).not.toContain("SEKRET-PARTNERA");
  });
});

// --- Zegar ---

describe("B3: zegar w budżecie i na indeksie", () => {
  it("sweep czyta z indeksu partner_open_events tylko otwarte rezerwacje partnerów, nie zamknięte ani cudze", async () => {
    const reservations = await reservationsCollection();
    const past = new Date(Date.now() - 3_600_000);
    const base = { seatId: "1-1", customerName: "B3", email: "b3@example.com", code: null, amount: TEST_PRICE, createdAt: past, expiresAt: past };
    const closed = Array.from({ length: 400 }, (_, i) => ({
      ...base,
      _id: new ObjectId(),
      eventId: `b3-closed-${i}`,
      status: i % 2 ? "paid" : "expired",
      active: i % 2 === 1,
      partner: { id: "partner-a", channel: "api", events: i % 2 ? { purchased: past } : { expired: past } },
    }));
    const website = Array.from({ length: 200 }, (_, i) => ({ ...base, _id: new ObjectId(), eventId: `b3-www-${i}`, status: "expired", active: false }));
    const open = [
      { ...base, _id: new ObjectId(), eventId: "b3-open-paid", status: "paid", active: true, partner: { id: "partner-a", channel: "api" } },
      { ...base, _id: new ObjectId(), eventId: "b3-open-held", status: "held", active: true, partner: { id: "partner-a", channel: "api" } },
      { ...base, _id: new ObjectId(), eventId: "b3-open-mcp", status: "held", active: true, expiresAt: new Date(), partner: { id: "partner-a", channel: "mcp" } },
    ];
    await reservations.insertMany([...closed, ...website, ...open] as unknown as Reservation[]);

    const explain = await reservations.find(partnerSweepFilter(new Date())).limit(100).explain("executionStats");
    const stats = explain.executionStats as { nReturned: number; totalKeysExamined: number; totalDocsExamined: number };
    expect(stats.nReturned).toBe(2); // paid bez zdarzenia i held po expiresAt; mcp jeszcze w oknie 60 s
    expect(JSON.stringify(explain.queryPlanner.winningPlan)).toContain("partner_open_events");
    expect(stats.totalKeysExamined).toBeLessThanOrEqual(10);
    expect(stats.totalDocsExamined).toBeLessThanOrEqual(5);
  });

  it("wolny partner: zegar zaczyna próby tylko przez CLOCK_BUDGET_MS i odpowiada; reszta zostaje na następny przebieg", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    respond = () => new Response("down", { status: 503 });
    await hook();
    for (let i = 0; i < 12; i++) await confirm(await partnerReservation("api"));
    const deliveries = await collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION);
    expect(await deliveries.countDocuments({ status: "pending" })).toBe(12);

    vi.useFakeTimers({ toFake: ["Date"] });
    const cronStart = Date.now() + 2 * 60_000; // wszystkie 12 już na termin
    vi.setSystemTime(cronStart);
    let attempts = 0;
    respond = () => {
      attempts++;
      vi.setSystemTime(Date.now() + 4_000); // każda próba „trwa” 4 s
      return new Response("down", { status: 503 });
    };
    const first = await apiCron(`Bearer ${CRON_SECRET}`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ events: 0, delivered: 0, failed: attempts });
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThan(12);
    // Przy 5 równoległych próbach po 4 s: najwyżej ostatnia piątka zaczęta tuż przed końcem budżetu.
    expect(attempts).toBeLessThanOrEqual(Math.ceil(CLOCK_BUDGET_MS / 4_000) + 5);
    const left = await deliveries.countDocuments({ status: "pending", nextAttemptAt: { $lte: new Date(cronStart) } });
    expect(left).toBe(12 - attempts);

    // Następny przebieg bierze resztę.
    attempts = 0;
    const second = await apiCron(`Bearer ${CRON_SECRET}`);
    expect(second.status).toBe(200);
    expect(attempts).toBeGreaterThan(0);
  });
});

describe("GET /api/cron/partner-events", () => {
  it("bez sekretu albo ze złym → 401", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await apiCron(`Bearer ${CRON_SECRET}`)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    expect((await apiCron(`Bearer ${"x".repeat(40)}`)).status).toBe(401);
    expect((await apiCron()).status).toBe(401);
  });

  it("bez pracy → 200 { events: 0, delivered: 0, failed: 0 }; z pracą liczy zdarzenia i dostawy", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    expect(await apiCron(`Bearer ${CRON_SECRET}`)).toEqual({ status: 200, body: { events: 0, delivered: 0, failed: 0 } });

    await hook();
    const id = await partnerReservation("api");
    await setExpiresAt(id, -1_000);
    const res = await apiCron(`Bearer ${CRON_SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ events: 1 });
    expect(sent).toHaveLength(1);
    expect(consoleError).not.toHaveBeenCalled();
  });
});
