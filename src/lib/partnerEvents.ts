// [E5] Zdarzenia dla partnerów: outbox i dostawa — CONTRACT.md §0c D41–D42, §2 partner_events
// i webhook_deliveries, §3 „Partnerzy — szczegóły”. Właściciel: Eryk (karta B).
// Skąd wiemy o sprzedaży i wygaśnięciu (D41): notifyPartner(reservationId) wołają acceptPayment, potwierdzenie
// partnera, odczyt rezerwacji partnera (API i MCP) i zegar co minutę (/api/cron/partner-events).
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { runAfterResponse } from "@/lib/after";
import {
  getDb,
  isDuplicateKeyError,
  PARTNER_EVENTS_COLLECTION,
  PARTNER_WEBHOOKS_COLLECTION,
  RESERVATIONS_COLLECTION,
  WEBHOOK_DELIVERIES_COLLECTION,
} from "@/lib/db";
import { signPayload } from "@/lib/partnerWebhooks";
import type {
  PartnerEvent,
  PartnerEventBody,
  PartnerEventType,
  PartnerWebhook,
  Reservation,
  WebhookDelivery,
} from "@/lib/types";

/** Odpowiedź partnera w tym czasie, inaczej próba nieudana (D42). */
const DELIVERY_TIMEOUT_MS = 5_000;

async function collections() {
  const db = await getDb();
  return {
    reservations: db.collection<Reservation>(RESERVATIONS_COLLECTION),
    events: db.collection<PartnerEvent>(PARTNER_EVENTS_COLLECTION),
    webhooks: db.collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION),
    deliveries: db.collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION),
  };
}

function eventBody(id: string, type: PartnerEventType, createdAt: Date, doc: Reservation): PartnerEventBody {
  const base = {
    reservationId: doc._id.toHexString(),
    eventId: doc.eventId,
    seatId: doc.seatId,
  };
  const channel = doc.partner!.channel;
  if (type === "ticket.purchased") {
    return {
      id,
      type,
      createdAt: createdAt.toISOString(),
      data: {
        ...base,
        code: doc.code ?? "",
        amount: doc.amount,
        paidAt: (doc.paidAt ?? createdAt).toISOString(),
        channel,
        paidWith: doc.partner?.confirmedAt ? "partner" : "customer",
      },
    };
  }
  return {
    id,
    type,
    createdAt: createdAt.toISOString(),
    data: { ...base, expiresAt: doc.expiresAt.toISOString(), channel },
  };
}

/** Zdarzenie w outboxie (najwyżej raz na rezerwację i typ) + dostawy dla aktywnych webhooków partnera. */
async function recordEvent(doc: Reservation, type: PartnerEventType): Promise<string | null> {
  const { events, webhooks, deliveries, reservations } = await collections();
  const reservationId = doc._id.toHexString();
  const createdAt = new Date();
  const id = `evt_${randomBytes(16).toString("hex")}`;
  const event: PartnerEvent = {
    _id: id,
    partnerId: doc.partner!.id,
    reservationId,
    type,
    createdAt,
    body: JSON.stringify(eventBody(id, type, createdAt, doc)),
  };
  try {
    await events.insertOne(event);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    return null; // Już jest (Z84).
  }
  const active = await webhooks
    .find({ partnerId: event.partnerId, active: true }, { projection: { _id: 1 } })
    .toArray();
  if (active.length > 0) {
    await deliveries.insertMany(
      active.map((webhook) => ({
        _id: new ObjectId(),
        eventId: id,
        webhookId: webhook._id,
        partnerId: event.partnerId,
        status: "pending" as const,
        attempts: 0,
        nextAttemptAt: createdAt,
      })),
      { ordered: false },
    );
  }
  const flag = type === "ticket.purchased" ? "partner.events.purchased" : "partner.events.expired";
  await reservations.updateOne({ _id: doc._id }, { $set: { [flag]: createdAt } });
  return id;
}

/**
 * Tworzy brakujące zdarzenie rezerwacji partnera (D41). Nigdy nie rzuca.
 * STUB — implementuje Eryk: atomowe zamknięcie wygasłej rezerwacji (api: po expiresAt, mcp: 60 s po),
 * settleLoyalty dla punktów, gwarancja „najwyżej jedno z dwóch zdarzeń” (Z82). Teraz: paid → ticket.purchased,
 * nieopłacona po expiresAt → reservation.expired, bez zamykania.
 */
export async function notifyPartner(reservationId: string): Promise<void> {
  try {
    if (!ObjectId.isValid(reservationId)) return;
    const { reservations } = await collections();
    const doc = await reservations.findOne({
      _id: new ObjectId(reservationId),
    });
    if (!doc?.partner) return;
    let eventId: string | null = null;
    if (doc.status === "paid" && !doc.partner.events?.purchased) {
      eventId = await recordEvent(doc, "ticket.purchased");
    } else if (doc.status !== "paid" && doc.expiresAt <= new Date() && !doc.partner.events?.expired) {
      eventId = await recordEvent(doc, "reservation.expired");
    }
    if (eventId) {
      const id = eventId;
      await runAfterResponse("partner:deliver", () => deliverEvent(id));
    }
  } catch (err) {
    console.error(`[partnerEvents] notifyPartner(${reservationId}):`, err);
  }
}

/** Jedna próba dostawy (D42). STUB — implementuje Eryk: zajęcie, DNS i blokada adresów, ponowienia. */
async function attemptDelivery(delivery: WebhookDelivery): Promise<"delivered" | "failed"> {
  const { events, webhooks, deliveries } = await collections();
  const [event, webhook] = await Promise.all([
    events.findOne({ _id: delivery.eventId }),
    webhooks.findOne({ _id: delivery.webhookId }),
  ]);
  if (!event || !webhook?.active) {
    await deliveries.updateOne({ _id: delivery._id }, { $set: { status: "cancelled" } });
    return "failed";
  }
  const timestamp = Math.floor(Date.now() / 1000);
  let status = 0;
  let lastError: string | undefined;
  try {
    const res = await fetch(webhook.url, {
      method: "POST",
      body: event.body,
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "X-Timestamp": String(timestamp),
        "X-Signature": signPayload(webhook.secret, timestamp, event.body),
        "X-Event-Id": event._id,
        "X-Event-Type": event.type,
        "User-Agent": "Konduktor-Webhooks/1.0",
      },
    });
    status = res.status;
    await res.body?.cancel().catch(() => {});
  } catch (err) {
    lastError = err instanceof Error ? err.name : "error";
  }
  const delivered = status >= 200 && status < 300;
  await deliveries.updateOne(
    { _id: delivery._id },
    {
      $set: {
        status: delivered ? "delivered" : "failed",
        lastStatus: status,
        ...(lastError ? { lastError } : {}),
        ...(delivered ? { deliveredAt: new Date() } : {}),
      },
      $inc: { attempts: 1 },
    },
  );
  return delivered ? "delivered" : "failed";
}

/** Wysyła wszystkie czekające dostawy jednego zdarzenia. Nigdy nie rzuca. */
export async function deliverEvent(eventId: string): Promise<void> {
  try {
    const { deliveries } = await collections();
    const pending = await deliveries.find({ eventId, status: "pending" }).toArray();
    await Promise.all(pending.map((delivery) => attemptDelivery(delivery)));
  } catch (err) {
    console.error(`[partnerEvents] deliverEvent(${eventId}):`, err);
  }
}

/** Zegar: rezerwacje partnerów bez zdarzenia (D41). STUB — implementuje Eryk (okno mcp, limit 100). */
export async function sweepPartnerEvents(): Promise<number> {
  const { reservations } = await collections();
  const missing = await reservations
    .find(
      {
        "partner.id": { $type: "string" },
        $or: [
          { status: "paid", "partner.events.purchased": { $exists: false } },
          {
            status: { $ne: "paid" },
            expiresAt: { $lte: new Date() },
            "partner.events.expired": { $exists: false },
          },
        ],
      },
      { projection: { _id: 1 } },
    )
    .limit(100)
    .toArray();
  for (const { _id } of missing) await notifyPartner(_id.toHexString());
  return missing.length;
}

/** Zegar: zaległe dostawy (D42). STUB — implementuje Eryk (ponowienia wg harmonogramu, limit 50, 5 naraz). */
export async function deliverDueWebhooks(): Promise<{
  delivered: number;
  failed: number;
}> {
  const { deliveries } = await collections();
  const due = await deliveries
    .find({ status: "pending", nextAttemptAt: { $lte: new Date() } })
    .limit(50)
    .toArray();
  let delivered = 0;
  let failed = 0;
  for (const delivery of due) {
    if ((await attemptDelivery(delivery)) === "delivered") delivered++;
    else failed++;
  }
  return { delivered, failed };
}
