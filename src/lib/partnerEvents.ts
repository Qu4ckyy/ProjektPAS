// [E5] Zdarzenia dla partnerów: outbox i dostawa — CONTRACT.md §0c D41–D42, §2 partner_events
// i webhook_deliveries, §3 „Partnerzy — szczegóły”, Z82–Z86, Z88, Z89, Z95. Właściciel: Eryk (karta B).
//
// Skąd wiemy o sprzedaży i wygaśnięciu (D41): notifyPartner(reservationId) wołają acceptPayment, potwierdzenie
// partnera, odczyt rezerwacji partnera (API i MCP) i zegar co minutę (/api/cron/partner-events).
//
// Co dokończy zegar, gdy funkcja padnie (Z83) — kolejność zapisów jest taka, że każdy stan pośredni widać:
//   1. zmiana statusu rezerwacji (paid / zamknięcie) bez zdarzenia → sweepPartnerEvents (brak partner.events.*),
//   2. zdarzenie bez dostaw → to samo: flaga partner.events.* zapisywana jest DOPIERO po dostawach,
//      a ponowne notifyPartner trafia w unikalne { reservationId, type } i tylko dokłada dostawy,
//   3. dostawy bez wysyłki (pending) albo porzucone w trakcie (sending z wygasłym lockUntil) → deliverDueWebhooks.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { MongoBulkWriteError, ObjectId, type Collection } from "mongodb";
import { runAfterResponse } from "@/lib/after";
import {
  getDb,
  isDuplicateKeyError,
  PARTNER_EVENTS_COLLECTION,
  PARTNER_WEBHOOKS_COLLECTION,
  RESERVATIONS_COLLECTION,
  WEBHOOK_DELIVERIES_COLLECTION,
} from "@/lib/db";
import { settleLoyalty } from "@/lib/loyalty";
import { bareHost, isAllowedLocalHost, isPublicAddress, signPayload } from "@/lib/partnerWebhooks";
import type {
  PartnerEvent,
  PartnerEventBody,
  PartnerEventType,
  PartnerWebhook,
  Reservation,
  WebhookDelivery,
} from "@/lib/types";
import { isReservationId } from "@/lib/validation";

/** Odpowiedź partnera w tym czasie, inaczej próba nieudana (D42). */
const DELIVERY_TIMEOUT_MS = 5_000;

/** DNS przed wysyłką też ma limit — wisząca nazwa nie może zatrzymać zegara. */
const DNS_TIMEOUT_MS = 3_000;

/** Rezerwacja z MCP wygasa dla partnera 60 s po expiresAt: okno D8 plus zapas na spóźniony webhook Stripe (D41). */
const MCP_EXPIRY_GRACE_MS = 60_000;

/** Ponowienia po nieudanej próbie: 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h (D42). */
export const RETRY_SCHEDULE_MS = [60_000, 300_000, 900_000, 3_600_000, 10_800_000, 21_600_000, 43_200_000];

/** Po tylu próbach (~22 h) dostawa ma status failed. */
export const MAX_DELIVERY_ATTEMPTS = RETRY_SCHEDULE_MS.length + 1;

/** Zajęta dostawa (sending) — po tym czasie uznajemy ją za porzuconą (padła funkcja). */
const DELIVERY_LOCK_MS = 30_000;

/** Zegar (§3, Z95): najwyżej tyle rezerwacji i dostaw na przebieg, po tyle dostaw naraz, w tym czasie. */
const SWEEP_LIMIT = 100;
const DUE_LIMIT = 50;
const DUE_CONCURRENCY = 5;
const DUE_TIME_BUDGET_MS = 45_000;

const USER_AGENT = "Konduktor-Webhooks/1.0";

type Collections = {
  reservations: Collection<Reservation>;
  events: Collection<PartnerEvent>;
  webhooks: Collection<PartnerWebhook>;
  deliveries: Collection<WebhookDelivery>;
};

async function collections(): Promise<Collections> {
  const db = await getDb();
  return {
    reservations: db.collection<Reservation>(RESERVATIONS_COLLECTION),
    events: db.collection<PartnerEvent>(PARTNER_EVENTS_COLLECTION),
    webhooks: db.collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION),
    deliveries: db.collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION),
  };
}

// --- Outbox (D41) ---

/** Treść zdarzenia z §2 — jawna lista pól, bez e-maila i imienia klienta (Z89). */
function eventBody(id: string, type: PartnerEventType, createdAt: Date, doc: Reservation): PartnerEventBody {
  const base = { reservationId: doc._id.toHexString(), eventId: doc.eventId, seatId: doc.seatId };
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
  return { id, type, createdAt: createdAt.toISOString(), data: { ...base, expiresAt: doc.expiresAt.toISOString(), channel } };
}

/** E11000 przy insertMany z ordered: false — wszystkie błędy to duplikaty (dostawa już jest). */
function onlyDuplicates(err: unknown): boolean {
  if (err instanceof MongoBulkWriteError) {
    const writeErrors = Array.isArray(err.writeErrors) ? err.writeErrors : [err.writeErrors];
    return writeErrors.length > 0 && writeErrors.every((e) => e.code === 11000);
  }
  return isDuplicateKeyError(err);
}

/**
 * Zdarzenie w outboxie (najwyżej raz na rezerwację i typ, Z84) → dostawy dla webhooków aktywnych w chwili
 * utworzenia zdarzenia → flaga partner.events.* → pierwsza próba po odpowiedzi. Zwraca true dla nowego zdarzenia.
 */
async function emit(cols: Collections, doc: Reservation, type: PartnerEventType): Promise<boolean> {
  const reservationId = doc._id.toHexString();
  const partnerId = doc.partner!.id;
  const createdAt = new Date();
  const id = `evt_${randomBytes(16).toString("hex")}`;
  let event: PartnerEvent = {
    _id: id,
    partnerId,
    reservationId,
    type,
    createdAt,
    // Body zapisane raz — każda próba wysyła te same bajty, a podpis liczy się z nich (D42).
    body: JSON.stringify(eventBody(id, type, createdAt, doc)),
  };
  let created = true;
  try {
    await cols.events.insertOne(event);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    // Zdarzenie już jest (równoległe notifyPartner albo przerwany przebieg) — dokładamy tylko brakujące kroki.
    const existing = await cols.events.findOne({ reservationId, type });
    if (!existing) throw err;
    event = existing;
    created = false;
  }

  const targets = await cols.webhooks
    .find({ partnerId, active: true, createdAt: { $lte: event.createdAt } }, { projection: { _id: 1 } })
    .toArray();
  if (targets.length > 0) {
    try {
      await cols.deliveries.insertMany(
        targets.map((webhook) => ({
          _id: new ObjectId(),
          eventId: event._id,
          webhookId: webhook._id,
          partnerId,
          status: "pending" as const,
          attempts: 0,
          nextAttemptAt: event.createdAt,
        })),
        { ordered: false },
      );
    } catch (err) {
      if (!onlyDuplicates(err)) throw err;
    }
  }

  const flag = type === "ticket.purchased" ? "partner.events.purchased" : "partner.events.expired";
  await cols.reservations.updateOne({ _id: doc._id }, { $set: { [flag]: event.createdAt } });
  const eventId = event._id;
  await runAfterResponse("partner:deliver", () => deliverEvent(eventId));
  return created;
}

/** Granica „po czasie” dla partnera (D41): api — od razu po expiresAt, mcp — 60 s po. */
function expiryCutoff(doc: Pick<Reservation, "partner">, now: Date): Date {
  return new Date(now.getTime() - (doc.partner?.channel === "mcp" ? MCP_EXPIRY_GRACE_MS : 0));
}

/** notifyPartner bez łapania błędów — zwraca true, gdy powstało nowe zdarzenie (zegar je liczy). */
async function notify(cols: Collections, reservationId: string): Promise<boolean> {
  if (!isReservationId(reservationId)) return false;
  const _id = new ObjectId(reservationId);
  let doc = await cols.reservations.findOne({ _id });
  if (!doc?.partner) return false;

  if (doc.status !== "paid") {
    if (doc.partner.events?.expired) return false;
    const cutoff = expiryCutoff(doc, new Date());
    const lapsed = !doc.active || doc.status === "expired" || doc.expiresAt <= cutoff;
    if (!lapsed) return false;
    if (doc.active) {
      // Pobrane punkty (MCP + płatność częściowo punktami): settleLoyalty sam zamyka i oddaje punkty (D17).
      if (doc.loyalty?.spend?.status === "done") await settleLoyalty({ reservationId });
      // Atomowe zamknięcie z warunkiem czasu: od tej chwili potwierdzenie (expiresAt > teraz) i płatność
      // (held + active) jej nie przyjmą, a spóźniona płatność dostaje zwrot (D8) — Z82.
      await cols.reservations.updateOne(
        { _id, status: "held", active: true, expiresAt: { $lte: cutoff } },
        { $set: { status: "expired", active: false } },
      );
    }
    // Stan końcowy: zamknięcie mogło nie trafić, bo w międzyczasie przyszło potwierdzenie albo płatność.
    doc = await cols.reservations.findOne({ _id });
    if (!doc?.partner) return false;
  }

  if (doc.status === "paid") return doc.partner.events?.purchased ? false : emit(cols, doc, "ticket.purchased");
  if (!doc.active && !doc.partner.events?.expired) return emit(cols, doc, "reservation.expired");
  return false;
}

/**
 * Tworzy brakujące zdarzenie rezerwacji partnera (D41): paid → ticket.purchased; nieopłacona i zamknięta
 * albo po czasie → atomowe zamknięcie → reservation.expired. Rezerwacja ma najwyżej jedno z dwóch
 * zdarzeń (Z82). Nigdy nie rzuca — błąd w logu, resztę dokończy zegar (Z83).
 */
export async function notifyPartner(reservationId: string): Promise<void> {
  try {
    await notify(await collections(), reservationId);
  } catch (err) {
    console.error(`[partnerEvents] notifyPartner(${reservationId}):`, err);
  }
}

/**
 * Zegar: rezerwacje partnerów bez należnego zdarzenia (paid bez events.purchased; nieopłacone po czasie albo
 * zamknięte bez events.expired), najwyżej 100 na przebieg. Zwraca liczbę nowych zdarzeń.
 */
export async function sweepPartnerEvents(): Promise<number> {
  const cols = await collections();
  const now = new Date();
  const missing = await cols.reservations
    .find(
      {
        "partner.id": { $type: "string" },
        $or: [
          { status: "paid", "partner.events.purchased": { $exists: false } },
          {
            status: { $ne: "paid" },
            "partner.events.expired": { $exists: false },
            $or: [
              { active: false },
              { "partner.channel": "api", expiresAt: { $lte: now } },
              { "partner.channel": "mcp", expiresAt: { $lte: new Date(now.getTime() - MCP_EXPIRY_GRACE_MS) } },
            ],
          },
        ],
      },
      { projection: { _id: 1 } },
    )
    .limit(SWEEP_LIMIT)
    .toArray();
  let created = 0;
  for (const { _id } of missing) {
    try {
      if (await notify(cols, _id.toHexString())) created++;
    } catch (err) {
      console.error(`[partnerEvents] sweep ${_id.toHexString()}:`, err);
    }
  }
  return created;
}

// --- Dostawa (D42) ---

type SendResult = { ok: true; status: number } | { ok: false; status?: number; error: string };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

/**
 * Z86: każdy adres hosta z DNS musi być publiczny — przed każdą wysyłką, bo DNS mógł się zmienić od
 * rejestracji (rebinding). Lokalny localhost przepuszczamy tylko przy PARTNER_WEBHOOK_ALLOW_LOCAL.
 */
async function checkDestination(url: URL): Promise<string | null> {
  const host = bareHost(url);
  if (isAllowedLocalHost(host)) return null;
  if (url.protocol !== "https:") return "blocked_address";
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await withTimeout(lookup(host, { all: true, verbatim: true }), DNS_TIMEOUT_MS)).map((a) => a.address);
    } catch {
      return "dns_error";
    }
  }
  return addresses.length > 0 && addresses.every(isPublicAddress) ? null : "blocked_address";
}

/** Jedna wysyłka: POST z gotowym body, nagłówki i podpis liczone przy tej próbie (D42). Treści odpowiedzi nie czytamy. */
async function send(webhook: PartnerWebhook, event: PartnerEvent): Promise<SendResult> {
  let url: URL;
  try {
    url = new URL(webhook.url);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  const blocked = await checkDestination(url);
  if (blocked) return { ok: false, error: blocked };

  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(url, {
      method: "POST",
      body: event.body,
      redirect: "manual", // za przekierowaniem nie idziemy (Z86)
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Timestamp": String(timestamp),
        "X-Signature": signPayload(webhook.secret, timestamp, event.body),
        "X-Event-Id": event._id,
        "X-Event-Type": event.type,
        "User-Agent": USER_AGENT,
      },
    });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    return { ok: false, status: res.status, error: res.status >= 300 && res.status < 400 ? "redirect" : `http_${res.status}` };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error" };
  }
}

/** Do wysłania teraz: pending z nadszłym terminem albo sending porzucone przez padniętą funkcję. */
function dueFilter(now: Date) {
  return {
    $or: [
      { status: "pending" as const, nextAttemptAt: { $lte: now } },
      { status: "sending" as const, lockUntil: { $lt: now } },
    ],
  };
}

type AttemptResult = "delivered" | "failed" | "cancelled" | "skipped";

/**
 * Jedna próba dostawy: atomowe zajęcie (attempts + 1, lockUntil) → webhook nadal active (inaczej cancelled,
 * Z88) → wysyłka → delivered / pending z następnym terminem / failed po 8. próbie. Kto nie zajął, nie wysyła.
 */
async function attemptDelivery(cols: Collections, deliveryId: ObjectId): Promise<AttemptResult> {
  const now = new Date();
  const claimed = await cols.deliveries.findOneAndUpdate(
    { _id: deliveryId, ...dueFilter(now) },
    { $set: { status: "sending", lockUntil: new Date(now.getTime() + DELIVERY_LOCK_MS) }, $inc: { attempts: 1 } },
    { returnDocument: "after" },
  );
  if (!claimed) return "skipped";
  const mine = { _id: claimed._id, status: "sending" as const, attempts: claimed.attempts };

  const [event, webhook] = await Promise.all([
    cols.events.findOne({ _id: claimed.eventId }),
    cols.webhooks.findOne({ _id: claimed.webhookId }),
  ]);
  if (!event || !webhook?.active) {
    await cols.deliveries.updateOne(mine, { $set: { status: "cancelled" }, $unset: { lockUntil: "" } });
    return "cancelled";
  }

  const result = await send(webhook, event);
  const finishedAt = new Date();
  if (result.ok) {
    await cols.deliveries.updateOne(mine, {
      $set: { status: "delivered", deliveredAt: finishedAt, lastStatus: result.status },
      $unset: { lockUntil: "", lastError: "" },
    });
    return "delivered";
  }
  const last = claimed.attempts >= MAX_DELIVERY_ATTEMPTS;
  await cols.deliveries.updateOne(mine, {
    $set: {
      status: last ? "failed" : "pending",
      // lastError — krótki kod do diagnozy, bez treści odpowiedzi partnera; nigdy nie wraca w API (Z89).
      lastError: result.error,
      ...(result.status === undefined ? {} : { lastStatus: result.status }),
      ...(last ? {} : { nextAttemptAt: new Date(finishedAt.getTime() + RETRY_SCHEDULE_MS[claimed.attempts - 1]) }),
    },
    $unset: { lockUntil: "", ...(result.status === undefined ? { lastStatus: "" } : {}) },
  });
  return "failed";
}

/** Pierwsza próba wszystkich dostaw jednego zdarzenia (po odpowiedzi API). Nigdy nie rzuca. */
export async function deliverEvent(eventId: string): Promise<void> {
  try {
    const cols = await collections();
    const due = await cols.deliveries.find({ eventId, ...dueFilter(new Date()) }, { projection: { _id: 1 } }).toArray();
    await Promise.all(due.map((delivery) => attemptDelivery(cols, delivery._id)));
  } catch (err) {
    console.error(`[partnerEvents] deliverEvent(${eventId}):`, err);
  }
}

/**
 * Zegar: zaległe dostawy (pending z nadszłym terminem, porzucone sending) — najwyżej 50, po 5 naraz, nowe
 * próby zaczynamy najwyżej przez 45 s (Z95). delivered / failed — wyniki prób w tym przebiegu.
 */
export async function deliverDueWebhooks(): Promise<{ delivered: number; failed: number }> {
  const cols = await collections();
  const startedAt = Date.now();
  const due = await cols.deliveries
    .find(dueFilter(new Date()), { projection: { _id: 1 } })
    .sort({ nextAttemptAt: 1 })
    .limit(DUE_LIMIT)
    .toArray();
  const counts = { delivered: 0, failed: 0 };
  let next = 0;
  const worker = async () => {
    while (next < due.length && Date.now() - startedAt < DUE_TIME_BUDGET_MS) {
      const delivery = due[next++];
      try {
        const result = await attemptDelivery(cols, delivery._id);
        if (result === "delivered") counts.delivered++;
        else if (result === "failed") counts.failed++;
      } catch (err) {
        // Błąd bazy przy jednej dostawie nie zatrzymuje reszty; lockUntil sam wygaśnie.
        console.error(`[partnerEvents] dostawa ${delivery._id.toHexString()}:`, err);
      }
    }
  };
  await Promise.all(Array.from({ length: DUE_CONCURRENCY }, worker));
  return counts;
}
