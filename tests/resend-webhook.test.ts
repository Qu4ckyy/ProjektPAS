// [E4] Karta C — webhook Resend (CONTRACT.md §3 „Webhook Resend”, D31, Z65–Z67). Właściciel: Mateusz.
// Podpis liczony w teście tą samą metodą co Svix, z testowym sekretem. markOfferUndeliverable (karta B)
// jest opakowany w vi.fn — prawdziwy, ale liczymy wywołania (Z67: raz przy powtórkach).
import { createHmac, randomBytes } from "node:crypto";
import { Collection, ObjectId } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as webhookRoute } from "@/app/api/webhooks/resend/route";
import { getDb, RESEND_EVENTS_COLLECTION, WAITLIST_COLLECTION } from "@/lib/db";
import { markOfferUndeliverable } from "@/lib/offers";
import { generateCode } from "@/lib/payments";
import { tagValue, verifyResendSignature } from "@/lib/resendWebhook";
import type { ResendEventLog, WaitlistEntry } from "@/lib/types";
import { reservationsCollection, resetTestData, WAITLIST_EVENT, type ApiResult } from "./helpers";

vi.mock("@/lib/offers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/offers")>();
  return { ...actual, markOfferUndeliverable: vi.fn(actual.markOfferUndeliverable) };
});

const markMock = vi.mocked(markOfferUndeliverable);

const SECRET = `whsec_${randomBytes(24).toString("base64")}`;

/** Podpis Svix: base64(HMAC-SHA256(base64decode(secret bez whsec_), "<id>.<ts>.<body>")). */
function sign(id: string, timestamp: number, body: string, secret = SECRET): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
}

let svixCounter = 0;

function signedHeaders(body: string, overrides: { id?: string; timestamp?: number; signature?: string } = {}) {
  const id = overrides.id ?? `msg_test_${++svixCounter}`;
  const timestamp = overrides.timestamp ?? Math.floor(Date.now() / 1000);
  return {
    "svix-id": id,
    "svix-timestamp": String(timestamp),
    "svix-signature": overrides.signature ?? `v1,${sign(id, timestamp, body)}`,
  };
}

async function post(body: string, headers: Record<string, string>): Promise<ApiResult> {
  const res = await webhookRoute(
    new Request("http://localhost:3000/api/webhooks/resend", { method: "POST", body, headers }),
  );
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

function bounceEvent(data: Record<string, unknown>, type = "email.bounced"): string {
  return JSON.stringify({
    type,
    created_at: new Date().toISOString(),
    data: { created_at: new Date().toISOString(), from: "onboarding@resend.dev", subject: "Zwolniło się miejsce", ...data },
  });
}

async function waitlistCollection() {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

async function resendEvents() {
  return (await getDb()).collection<ResendEventLog>(RESEND_EVENTS_COLLECTION);
}

let counter = 0;

/** Oferta po wysłanym mailu: offered, offerEmail sent z resendId, rezerwacja held z waitlistId. */
async function insertSentOffer(): Promise<{ waitlistId: string; reservationId: string; resendId: string }> {
  counter++;
  const waitlistId = counter.toString(16).padStart(32, "b");
  const reservationId = new ObjectId();
  const resendId = `re_offer_${counter}_${randomBytes(4).toString("hex")}`;
  const now = new Date();
  const expiresAt = new Date(Date.now() + 60_000);
  await (await reservationsCollection()).insertOne({
    _id: reservationId,
    eventId: WAITLIST_EVENT._id,
    seatId: `9-${counter}`,
    customerName: "Ola Kolejkowa",
    email: `bounced+oferta${counter}@resend.dev`,
    amount: WAITLIST_EVENT.price,
    code: null,
    status: "held",
    active: true,
    createdAt: now,
    expiresAt,
    waitlistId,
  });
  await (await waitlistCollection()).insertOne({
    _id: waitlistId,
    eventId: WAITLIST_EVENT._id,
    customerName: "Ola Kolejkowa",
    email: `bounced+oferta${counter}@resend.dev`,
    seq: counter,
    status: "offered",
    active: true,
    joinedAt: now,
    updatedAt: now,
    reservationId: reservationId.toHexString(),
    seatId: `9-${counter}`,
    offerExpiresAt: expiresAt,
    offerEmail: { status: "sent", attempts: 1, resendId, at: now },
  });
  return { waitlistId, reservationId: reservationId.toHexString(), resendId };
}

async function expectUndeliverable(waitlistId: string, reservationId: string) {
  expect(await (await waitlistCollection()).findOne({ _id: waitlistId })).toMatchObject({
    status: "missed",
    active: false,
    missedReason: "undeliverable",
    offerEmail: { status: "bounced" },
  });
  expect(await (await reservationsCollection()).findOne({ _id: new ObjectId(reservationId) })).toMatchObject({
    status: "expired",
    active: false,
  });
}

async function expectUntouched(waitlistId: string) {
  expect(await (await waitlistCollection()).findOne({ _id: waitlistId })).toMatchObject({
    status: "offered",
    offerEmail: { status: "sent" },
  });
  expect(await (await resendEvents()).countDocuments({})).toBe(0);
  expect(markMock).not.toHaveBeenCalled();
}

beforeEach(async () => {
  await resetTestData();
  markMock.mockClear();
  vi.stubEnv("RESEND_WEBHOOK_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/webhooks/resend — poprawny podpis", () => {
  it("email.bounced z tagiem waitlist_id (obiekt) → 200 i oferta niedoręczona", async () => {
    const { waitlistId, reservationId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId, to: ["bounced@resend.dev"], tags: { kind: "offer", waitlist_id: waitlistId } });
    const headers = signedHeaders(body);

    const res = await post(body, headers);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    await expectUndeliverable(waitlistId, reservationId);
    expect(markMock).toHaveBeenCalledTimes(1);
    expect(markMock).toHaveBeenCalledWith(waitlistId, "bounced");
    expect(await (await resendEvents()).findOne({ _id: headers["svix-id"] })).toMatchObject({
      type: "email.bounced",
      emailId: resendId,
      outcome: "offer_undeliverable",
    });
  });

  it("tagi jako tablica [{ name, value }] też działają", async () => {
    const { waitlistId, reservationId } = await insertSentOffer();
    const body = bounceEvent({ email_id: "re_inny", tags: [{ name: "waitlist_id", value: waitlistId }] });
    expect((await post(body, signedHeaders(body))).status).toBe(200);
    await expectUndeliverable(waitlistId, reservationId);
  });

  it("bez tagu → zapis po offerEmail.resendId; email.failed działa jak bounced", async () => {
    const { waitlistId, reservationId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId }, "email.failed");
    expect((await post(body, signedHeaders(body))).status).toBe(200);
    await expectUndeliverable(waitlistId, reservationId);
  });

  it("kilka podpisów w nagłówku (rotacja sekretu) — wystarczy jeden poprawny", async () => {
    const { waitlistId, reservationId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId });
    const id = "msg_rotacja";
    const ts = Math.floor(Date.now() / 1000);
    const headers = signedHeaders(body, {
      id,
      timestamp: ts,
      signature: `v1,${sign(id, ts, body, `whsec_${randomBytes(24).toString("base64")}`)} v1,${sign(id, ts, body)}`,
    });
    expect((await post(body, headers)).status).toBe(200);
    await expectUndeliverable(waitlistId, reservationId);
  });

  it("bounce maila z biletem → ticket_bounced, bilet dalej paid", async () => {
    const reservationId = new ObjectId();
    const code = generateCode();
    await (await reservationsCollection()).insertOne({
      _id: reservationId,
      eventId: WAITLIST_EVENT._id,
      seatId: "1-1",
      customerName: "Anna",
      email: "bounced@resend.dev",
      amount: WAITLIST_EVENT.price,
      code,
      status: "paid",
      active: true,
      createdAt: new Date(),
      expiresAt: new Date(),
      paidAt: new Date(),
      ticketEmail: { status: "sent", attempts: 1, resendId: "re_ticket_1", at: new Date() },
    });
    const body = bounceEvent({ email_id: "re_ticket_1" });
    const headers = signedHeaders(body);

    expect((await post(body, headers)).status).toBe(200);
    expect(await (await reservationsCollection()).findOne({ _id: reservationId })).toMatchObject({
      status: "paid",
      active: true,
      code,
      ticketEmail: { status: "bounced" },
    });
    expect(await (await resendEvents()).findOne({ _id: headers["svix-id"] })).toMatchObject({ outcome: "ticket_bounced" });
    expect(markMock).not.toHaveBeenCalled();
  });

  it("nieznany email_id → 200 unmatched", async () => {
    const body = bounceEvent({ email_id: "re_nie_znamy" });
    const headers = signedHeaders(body);
    expect((await post(body, headers)).status).toBe(200);
    expect(await (await resendEvents()).findOne({ _id: headers["svix-id"] })).toMatchObject({
      emailId: "re_nie_znamy",
      outcome: "unmatched",
    });
  });

  it("email.delivered → 200 ignored, oferta bez zmian", async () => {
    const { waitlistId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId, tags: { waitlist_id: waitlistId } }, "email.delivered");
    const headers = signedHeaders(body);
    expect((await post(body, headers)).status).toBe(200);
    expect(await (await waitlistCollection()).findOne({ _id: waitlistId })).toMatchObject({ status: "offered" });
    expect(await (await resendEvents()).findOne({ _id: headers["svix-id"] })).toMatchObject({ outcome: "ignored" });
    expect(markMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/webhooks/resend — odrzucenia (Z66)", () => {
  it("zły podpis, brak nagłówków, znacznik sprzed 6 min, zmienione body → 400 i nic się nie zmienia", async () => {
    const { waitlistId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId, tags: { waitlist_id: waitlistId } });
    const good = signedHeaders(body);
    const sixMinutesAgo = Math.floor(Date.now() / 1000) - 6 * 60;

    const cases: [string, string, Record<string, string>][] = [
      ["zły podpis", body, { ...good, "svix-signature": `v1,${Buffer.from("x".repeat(32)).toString("base64")}` }],
      ["podpis innym sekretem", body, { ...good, "svix-signature": `v1,${sign(good["svix-id"], Number(good["svix-timestamp"]), body, "whsec_aW5ueQ==")}` }],
      ["brak svix-id", body, { "svix-timestamp": good["svix-timestamp"], "svix-signature": good["svix-signature"] }],
      ["brak svix-timestamp", body, { "svix-id": good["svix-id"], "svix-signature": good["svix-signature"] }],
      ["brak svix-signature", body, { "svix-id": good["svix-id"], "svix-timestamp": good["svix-timestamp"] }],
      ["brak nagłówków", body, {}],
      ["znacznik sprzed 6 min", body, signedHeaders(body, { timestamp: sixMinutesAgo })],
      ["zmienione body", body.replace(resendId, "re_cudzy"), good],
      ["v2 zamiast v1", body, { ...good, "svix-signature": good["svix-signature"].replace("v1,", "v2,") }],
    ];
    for (const [label, sentBody, headers] of cases) {
      const res = await post(sentBody, headers);
      expect(res.status, label).toBe(400);
      expect(res.body, label).toMatchObject({ error: "INVALID_SIGNATURE" });
    }
    await expectUntouched(waitlistId);
  });

  it("brak RESEND_WEBHOOK_SECRET → 400", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", "");
    const { waitlistId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId });
    expect((await post(body, signedHeaders(body))).status).toBe(400);
    await expectUntouched(waitlistId);
  });

  it("body > 1 MB → 400", async () => {
    const body = bounceEvent({ email_id: "re_x", padding: "x".repeat(1024 * 1024) });
    const res = await post(body, signedHeaders(body));
    expect(res.status).toBe(400);
  });
});

describe("powtórki webhooka (Z67)", () => {
  it("ten sam svix-id 2× po kolei → drugi raz 200 bez zmian", async () => {
    const { waitlistId, reservationId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId, tags: { waitlist_id: waitlistId } });
    const headers = signedHeaders(body);
    expect((await post(body, headers)).status).toBe(200);
    expect((await post(body, headers)).status).toBe(200);
    await expectUndeliverable(waitlistId, reservationId);
    expect(markMock).toHaveBeenCalledTimes(1);
    expect(await (await resendEvents()).countDocuments({})).toBe(1);
  });

  it("ten sam svix-id 5× równolegle → markOfferUndeliverable raz", async () => {
    const { waitlistId, reservationId, resendId } = await insertSentOffer();
    const body = bounceEvent({ email_id: resendId, tags: { waitlist_id: waitlistId } });
    const headers = signedHeaders(body);
    const results = await Promise.all(Array.from({ length: 5 }, () => post(body, headers)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    await expectUndeliverable(waitlistId, reservationId);
    expect(markMock).toHaveBeenCalledTimes(1);
    expect(await (await resendEvents()).countDocuments({})).toBe(1);
  });
});

describe("błąd po naszej stronie", () => {
  it("błąd bazy → 500 bez szczegółów (Resend ponowi), bez wpisu w resend_events", async () => {
    const body = bounceEvent({ email_id: "re_db" });
    const spy = vi.spyOn(Collection.prototype, "findOne").mockRejectedValueOnce(new Error("MongoNetworkError: tajne"));
    const res = await post(body, signedHeaders(body));
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: "INTERNAL_ERROR" });
    expect(res.text).not.toContain("tajne");
    expect(await (await resendEvents()).countDocuments({})).toBe(0);
  });
});

describe("verifyResendSignature i tagValue", () => {
  const body = '{"type":"email.bounced"}';
  const now = 1_800_000_000_000;
  const ts = Math.floor(now / 1000);
  const headers = (timestamp: number) =>
    new Headers({ "svix-id": "msg_1", "svix-timestamp": String(timestamp), "svix-signature": `v1,${sign("msg_1", timestamp, body)}` });

  it("granica ±5 min", () => {
    expect(verifyResendSignature(body, headers(ts), SECRET, now)).toBe(true);
    expect(verifyResendSignature(body, headers(ts - 300), SECRET, now)).toBe(true);
    expect(verifyResendSignature(body, headers(ts + 300), SECRET, now)).toBe(true);
    expect(verifyResendSignature(body, headers(ts - 301), SECRET, now)).toBe(false);
    expect(verifyResendSignature(body, headers(ts + 301), SECRET, now)).toBe(false);
  });

  it("zły znacznik czasu i pusty sekret → false", () => {
    const h = new Headers({ "svix-id": "msg_1", "svix-timestamp": "teraz", "svix-signature": "v1,abc" });
    expect(verifyResendSignature(body, h, SECRET, now)).toBe(false);
    expect(verifyResendSignature(body, headers(ts), "", now)).toBe(false);
  });

  it("tagi: obiekt, tablica, śmieci", () => {
    expect(tagValue({ waitlist_id: "abc" }, "waitlist_id")).toBe("abc");
    expect(tagValue([{ name: "kind", value: "offer" }, { name: "waitlist_id", value: "abc" }], "waitlist_id")).toBe("abc");
    expect(tagValue({ waitlist_id: 5 }, "waitlist_id")).toBeNull();
    expect(tagValue("waitlist_id=abc", "waitlist_id")).toBeNull();
    expect(tagValue(undefined, "waitlist_id")).toBeNull();
  });
});
